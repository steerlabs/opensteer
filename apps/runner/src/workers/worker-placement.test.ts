import { GroupMemory } from "./group-memory.js";
import { cleanupMs, workerRunLimit } from "./worker-commands.js";
import { createId } from "@opensteer/core";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { HarnessProcessLaunch, HarnessWorkerLaunch } from "@opensteer/harness";
import { signInRenewalsUnderWay, trackSignInRenewal } from "@opensteer/harness";
import { runMemoryAllowanceBytes as allowance } from "../runtime/warm-engine-pool.js";
import * as sshLaunch from "./ssh-launch.js";
import { PccClient, PccRefusal, pccSocket, type Worker } from "./pcc-client.js";
import { WorkerPlacement, capacityWaitMs, type PlacedRun } from "./worker-placement.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

afterEach(() => {
  vi.useRealTimers();
});

const MiB = 1024 ** 2;
const computerReserve = 768 * MiB;
const workerReserve = 1024 * MiB;

function fixture(report?: (message: string) => void) {
  const client = new PccClient("test");
  const available = vi.fn(() => 0);
  const status = {
    available: true,
    active: 0,
    limit: 3,
    ready: 2,
    poolStarting: 0,
    now: new Date().toISOString(),
    expiresAt: null as string | null,
    limits: { defaultLeaseSeconds: 60, maxWaitSeconds: 10, maxAgeSeconds: 7200 },
    worker: { memoryMiB: 4096, vcpus: 2 },
    layout: {
      readWrite: [
        "/home",
        ...(process.platform === "darwin" ? [realpathSync.native("/home")] : []),
      ],
      readOnly: ["/usr", "/opt"],
      private: ["/tmp", "/var"],
    },
  };
  const machine = (id: string): Worker => ({
    id,
    state: "running",
    leaseUntil: new Date(Date.now() + 60_000).toISOString(),
    maxUntil: new Date(Date.now() + 7_200_000).toISOString(),
    version: "v1",
    ssh: {
      address: "10.0.0.1",
      port: 22,
      user: "owner",
      hostKey: "ssh-ed25519 AAAA",
      identityFile: "/key",
    },
  });
  vi.spyOn(client, "status").mockResolvedValue(status);
  vi.spyOn(client, "create").mockImplementation(async (id) => machine(id));
  vi.spyOn(client, "get").mockImplementation(async (id) => machine(id));
  vi.spyOn(client, "wait").mockImplementation(async (id) => machine(id));
  vi.spyOn(client, "extend").mockImplementation(async (id) => machine(id));
  vi.spyOn(client, "release").mockResolvedValue({ state: "released", accessClosed: true });
  const wrap = (launch: HarnessProcessLaunch) => launch;
  const close = vi.fn(async () => ({ empty: true, oom: false }));
  const start = vi.fn((input: sshLaunch.WorkerStart) => {
    input.onRemote();
    return { ready: Promise.resolve(), close, wrap };
  });
  const memoryBytes = vi.fn(async () => 2 * allowance + workerReserve);
  const idle = vi.fn(async () => true);
  const ssh = vi.fn(async (_id: string) => ({
    start: (input: sshLaunch.WorkerStart) => start(input),
    memoryBytes: () => memoryBytes(),
    idle,
    close: async () => {},
  }));
  const log = vi.fn();
  const pool = new WorkerPlacement(client, available, ssh, undefined, { report, log });
  vi.spyOn(pool, "canPlace", "get").mockReturnValue(true);
  // Most cases exercise a second run on a busy computer. The existing run
  // has reached its reservation so available memory already accounts for it.
  const busy = createId("run");
  pool.memory.reserveLocal(busy, "other");
  const group = new GroupMemory();
  group.sample("anon " + allowance);
  pool.memory.track(busy, group);
  const plan: HarnessWorkerLaunch = {
    credentials: {},
    executable: "/usr/bin/engine",
    links: [],
    store: "/home/user",
    homeVariable: "TEST",
  };
  const workerLaunch = vi.fn(async (): Promise<HarnessWorkerLaunch | undefined> => plan);
  const input = {
    engine: "test",
    threadId: createId("thread"),
    runId: createId("run"),
    bindingGeneration: 1,
    context: {
      personalContext: true,
      environment: {},
      providerState: {
        kind: "ambient" as const,
        privateStateRoot: "/home/user",
        providerHomeDirectory: undefined,
        store: { directory: "/store", id: "test" },
        continuationKey: "test",
      },
    },
    adapter: { workerLaunch },
    cwd: "/home/user",
    urls: Promise.resolve(["browser", "tools"]),
    warm: false,
    voice: false,
    contain: wrap,
    signal: new AbortController().signal,
  };
  const place = () => pool.place(input);
  const freeRoom = (state: string) => {
    if (state === "waiting") available.mockReturnValueOnce(8 * allowance);
  };
  return {
    pool,
    busy,
    freeRoom,
    log,
    status,
    client,
    available,
    place,
    input,
    workerLaunch,
    close,
    start,
    ssh,
    memoryBytes,
    idle,
    machine,
  };
}

// A shortage now queues the run instead of immediately overfilling the computer.
async function expectWaiting(f: ReturnType<typeof fixture>) {
  const controller = new AbortController();
  const progress = vi.fn((state: string) => {
    if (state === "waiting") controller.abort();
  });
  const result = await f.pool.place({ ...f.input, signal: controller.signal, progress });
  expect(progress).toHaveBeenCalledWith("waiting");
  expect(result).toBeUndefined();
}

it("reserves live runs until completion and credits only their current usage", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.available.mockReturnValue(2 * allowance + computerReserve);
  const [a, b, c] = await Promise.all([f.place(), f.place(), f.place()]);
  expect([a, b]).toEqual([undefined, undefined]);
  expect(c).toBeDefined();
  expect(f.workerLaunch).toHaveBeenCalledTimes(1);
  await c!.finish(false);
  const memory = new GroupMemory();
  memory.sample("anon " + allowance / 4);
  f.pool.memory.track(f.input.runId, memory);
  const waiting = await f.place();
  expect(waiting).toBeDefined();
  await waiting!.finish(false);
  // Both starts share this sample. Credit it only once.
  memory.sample("anon " + allowance);
  f.available.mockReturnValue(2 * allowance + computerReserve);
  expect(await f.place()).toBeUndefined();
});

it("keeps warm engines, voice calls and engines without a worker layout local", async () => {
  const f = fixture();
  for (const override of [{ warm: true }, { voice: true }, { adapter: {} }]) {
    expect(await f.pool.place({ ...f.input, ...override })).toBeUndefined();
  }
  expect(f.workerLaunch).not.toHaveBeenCalled();
  f.workerLaunch.mockResolvedValue(undefined);
  expect(await f.place()).toBeUndefined();
  expect(f.client.status).not.toHaveBeenCalled();
});

it("fills held workers first, renews active workers and releases idle ones once", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const first = await f.place();
  const [second, third] = await Promise.all([f.place(), f.place()]);
  expect(f.client.status).toHaveBeenCalledTimes(3);
  expect(f.client.create).toHaveBeenCalledTimes(2);
  expect(f.memoryBytes).toHaveBeenCalled();
  await third!.finish(false);
  expect(f.client.release).not.toHaveBeenCalled();
  await first!.finish(false);
  vi.mocked(f.client.extend).mockRejectedValueOnce(new Error("reply lost"));
  await vi.advanceTimersByTimeAsync(40_000);
  expect(f.client.get).toHaveBeenCalledTimes(1);
  expect(f.client.extend).toHaveBeenCalledTimes(4);
  expect(f.client.extend).toHaveBeenCalledWith(vi.mocked(f.client.create).mock.calls[0]![0], 60);
  await second!.finish(false);
  // Never leave two idle workers after a burst.
  expect(f.client.release).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(50_000);
  expect(f.client.release).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(f.client.extend).toHaveBeenCalledTimes(6);
  const next = await f.place();
  expect(f.client.create).toHaveBeenCalledTimes(3);
  await next!.finish(false);
});

it("waits for proof of cleanup before returning a slot and retires an unverified worker", async () => {
  const f = fixture();
  const first = await f.place();
  const second = await f.place();
  const gate = Promise.withResolvers<{ empty: boolean; oom: boolean }>();
  f.close.mockReturnValueOnce(gate.promise);
  const ending = first!.finish(false);
  f.status.ready = 0;
  f.status.poolStarting = 1;
  await expectWaiting(f);
  gate.resolve({ empty: true, oom: false });
  await ending;
  const third = await f.place();
  expect(third).toBeDefined();
  vi.mocked(f.client.get).mockImplementation(async (id) => ({ ...f.machine(id), state: "erased" }));
  f.close.mockResolvedValueOnce({ empty: false, oom: false });
  await second!.finish(false);
  await expectWaiting(f);
  await third!.finish(false);
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("uses the advertised worker memory and the version from each wait", async () => {
  const f = fixture();
  vi.mocked(f.client.create).mockImplementation(async (id) => ({
    ...f.machine(id),
    state: "starting",
  }));
  vi.mocked(f.client.wait).mockImplementationOnce(async (id) => ({
    ...f.machine(id),
    state: "unavailable",
    version: "v2",
  }));
  const a = await f.place();
  const b = await f.place();
  expect(vi.mocked(f.client.wait).mock.calls.map((args) => args[1])).toEqual(["v1", "v2"]);
  expect(f.memoryBytes).toHaveBeenCalledOnce();
  await a!.finish(false);
  await b!.finish(false);
});

it("sweeps prior reservations without racing a new worker", async () => {
  const f = fixture();
  const old = randomUUID();
  const gate = Promise.withResolvers<{ id: string }[]>();
  vi.spyOn(f.client, "list").mockReturnValue(gate.promise);
  vi.mocked(f.client.get).mockImplementation(async (id) => ({ ...f.machine(id), state: "ended" }));
  vi.mocked(f.client.wait).mockImplementation(async (id) => ({
    ...f.machine(id),
    state: "erased",
  }));
  const sweeping = f.pool.sweep(vi.fn());
  const run = await f.place();
  gate.resolve([{ id: old }, { id: vi.mocked(f.client.create).mock.calls[0]![0] }]);
  await sweeping;
  expect(f.client.release).toHaveBeenCalledExactlyOnceWith(old, expect.any(AbortSignal));
  await run!.finish(false);
});

it.each([
  "sample",
  "credential",
  "status",
  "off",
  "create",
  "wait",
  "ended",
  "missing SSH",
  "expired",
  "too small",
  "missing memory",
  "pin",
  "spawn",
  "handshake",
])("falls back on %s failure", async (failure) => {
  const f = fixture();
  const error = new Error("not available");
  switch (failure) {
    case "sample":
      f.available.mockImplementation(() => {
        throw error;
      });
      break;
    case "credential":
      f.workerLaunch.mockRejectedValue(error);
      break;
    case "status":
      vi.mocked(f.client.status).mockRejectedValue(error);
      break;
    case "off":
      f.status.available = false;
      break;
    case "create":
      vi.mocked(f.client.create).mockRejectedValue(error);
      break;
    case "wait":
      vi.mocked(f.client.create).mockImplementation(async (id) => ({
        ...f.machine(id),
        state: "starting",
      }));
      vi.mocked(f.client.wait).mockRejectedValue(error);
      break;
    case "ended":
      vi.mocked(f.client.create).mockImplementation(async (id) => ({
        ...f.machine(id),
        state: "ended",
      }));
      break;
    case "missing SSH":
      vi.mocked(f.client.create).mockImplementation(async (id) => ({
        ...f.machine(id),
        ssh: undefined,
      }));
      break;
    case "expired":
      vi.mocked(f.client.create).mockImplementation(async (id) => ({
        ...f.machine(id),
        leaseUntil: new Date(0).toISOString(),
      }));
      break;
    case "too small":
      f.status.worker.memoryMiB = 1024;
      break;
    case "missing memory":
      vi.mocked(f.client.status).mockResolvedValue({
        ...f.status,
        worker: { memoryMiB: Number.NaN },
      });
      f.memoryBytes.mockRejectedValue(error);
      break;
    case "pin":
      f.ssh.mockRejectedValue(error);
      break;
    case "spawn":
      f.start.mockImplementation(() => {
        throw error;
      });
      break;
    case "handshake":
      f.start.mockImplementation(() => ({
        ready: Promise.reject(error),
        close: f.close,
        wrap: f.input.contain,
      }));
      break;
  }
  expect(await f.pool.place({ ...f.input, progress: f.freeRoom })).toBeUndefined();
  await Promise.resolve();
  expect(f.client.release).toHaveBeenCalledTimes(vi.mocked(f.client.create).mock.calls.length);
});

it("falls back at the placement deadline even when sign-in storage stops responding", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.workerLaunch.mockReturnValue(Promise.withResolvers<HarnessWorkerLaunch>().promise);
  const result = f.place();
  await vi.advanceTimersByTimeAsync(3000);
  expect(await result).toBeUndefined();
  expect(f.client.create).not.toHaveBeenCalled();
});

it("releases a reservation when waiting for SSH times out", async () => {
  const f = fixture();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  vi.mocked(f.client.create).mockImplementation(async (id) => ({
    ...f.machine(id),
    state: "starting",
  }));
  vi.mocked(f.client.wait).mockImplementation(async (id, _version, _seconds, signal) => {
    f.available.mockReturnValue(8 * allowance);
    deadline.abort();
    signal.throwIfAborted();
    return f.machine(id);
  });
  expect(await f.place()).toBeUndefined();
  expect(f.client.release).toHaveBeenCalledExactlyOnceWith(
    vi.mocked(f.client.create).mock.calls[0]![0],
    expect.any(AbortSignal),
  );
});

it("shares one newly attached worker and never spends a ready count twice", async () => {
  const f = fixture();
  f.status.ready = 1;
  const gate = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    f.status.ready = 0;
    await gate.promise;
    return f.machine(id);
  });
  const burst = Promise.all([f.place(), f.place(), expectWaiting(f)]);
  await vi.waitFor(() => expect(f.client.create).toHaveBeenCalledOnce());
  gate.resolve();
  const [a, b, c] = await burst;
  expect(a && b).toBeDefined();
  expect(c).toBeUndefined();
  expect(f.client.create).toHaveBeenCalledOnce();
  expect(f.client.status).toHaveBeenCalledTimes(2);
  await Promise.all([a!.finish(false), b!.finish(false)]);
});

it.each(["age", "lease", "renewal"])(
  "drains without interrupting existing runs at %s cutoff",
  async (cause) => {
    vi.useFakeTimers();
    const f = fixture();
    vi.mocked(f.client.create).mockImplementation(async (id) => ({
      ...f.machine(id),
      ...(cause === "age" ? { maxUntil: new Date(Date.now() + 1000).toISOString() } : {}),
      ...(cause === "lease" ? { leaseUntil: new Date(Date.now() + 1000).toISOString() } : {}),
    }));
    const run = await f.place();
    f.status.ready = 0;
    f.status.poolStarting = 1;
    vi.mocked(f.client.extend).mockRejectedValue(new Error());
    vi.mocked(f.client.get).mockRejectedValue(new Error());
    await vi.advanceTimersByTimeAsync(cause === "renewal" ? 20_000 : 2_000);
    await expectWaiting(f);
    expect(f.client.release).not.toHaveBeenCalled();
    await run!.finish(false);
    expect(f.client.release).toHaveBeenCalledOnce();
  },
);

it("waits for access closure even beyond max age without reading lease or erasure state", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const run = await f.place();
  f.close.mockResolvedValueOnce({ empty: false, oom: false });
  vi.mocked(f.client.release).mockRejectedValue(new Error("offline"));
  const { unproven } = await run!.finish(false);
  const done = vi.fn();
  void unproven!.then(done);
  // Reach two seconds before the next capped retry, long past the worker age limit.
  await vi.advanceTimersByTimeAsync(8_040_000);
  expect(done).not.toHaveBeenCalled();
  expect(f.client.get).not.toHaveBeenCalled();
  expect(f.client.wait).not.toHaveBeenCalled();
  vi.mocked(f.client.release).mockResolvedValue({ state: "released", accessClosed: true });
  await vi.advanceTimersByTimeAsync(2000);
  expect(done).toHaveBeenCalledOnce();
});

it("stops and joins sibling cleanups before asking PCC to close access", async () => {
  const f = fixture();
  const first = await f.place();
  const stop = vi.fn();
  const second = await f.pool.place({ ...f.input, onRetired: stop });
  const gate = Promise.withResolvers<{ empty: boolean; oom: boolean }>();
  f.close.mockResolvedValueOnce({ empty: false, oom: false }).mockReturnValueOnce(gate.promise);
  const end = first!.finish(false);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  const sibling = second!.finish(true);
  expect(f.client.release).not.toHaveBeenCalled();
  gate.resolve({ empty: false, oom: true });
  expect(await end).toEqual({ oom: false, reservation: allowance });
  expect(await sibling).toEqual({ oom: true, reservation: allowance });
  expect(f.close).toHaveBeenCalledTimes(2);
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("keeps a pending reservation for a sibling when the opener cancels", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const opener = new AbortController();
  vi.mocked(f.client.create).mockImplementation(async (id, _seconds, signal) => {
    await gate.promise;
    signal.throwIfAborted();
    return f.machine(id);
  });
  const first = f.pool.place({ ...f.input, signal: opener.signal });
  await vi.waitFor(() => expect(f.client.create).toHaveBeenCalledOnce());
  const second = f.place();
  opener.abort();
  gate.resolve();
  expect(await first).toBeUndefined();
  const sibling = await second;
  expect(sibling).toBeDefined();
  expect(f.client.release).not.toHaveBeenCalled();
  expect(f.client.create).toHaveBeenCalledOnce();
  await sibling!.finish(false);
  await f.pool.shutdown();
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("rejects private Runner releases and messaging workspaces before reserving a PCC worker", async () => {
  const report = vi.fn();
  const f = fixture(report);
  const launch = (base: string, cwd = f.input.cwd) =>
    f.pool.place({
      progress: f.freeRoom,
      ...f.input,
      cwd,
      checks: {
        directories: [],
        files: [],
        writable: [cwd],
        instructions: "/home/user/instructions",
        executables: [base + "/node", base + "/browser-harness"],
      },
    });
  for (let n = 0; n < 2; n++)
    expect(await launch("/var/lib/opensteer-pcc-runners/release")).toBeUndefined();
  expect(report).toHaveBeenCalledOnce();
  expect(
    await launch("/opt/opensteer/release", "/tmp/opensteer-messaging-abc/session"),
  ).toBeUndefined();
  expect(f.client.create).not.toHaveBeenCalled();
  expect(f.ssh).not.toHaveBeenCalled();
  const placed = await launch("/opt/opensteer/release");
  expect(placed).toBeDefined();
  expect(await launch("/opt/opensteer/release", "/home/user2-private/../tmp")).toBeUndefined();
  expect(f.start).toHaveBeenCalledOnce();
  await placed!.finish(false);
});

it("uses a one-hour permission including attachment time and reports its actual end", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const end = new Date(Date.now() + 3600000).toISOString();
  f.status.expiresAt = end;
  f.status.limits.maxAgeSeconds = 3600;
  vi.mocked(f.client.create).mockImplementation(async (id) => ({
    ...f.machine(id),
    state: "starting",
  }));
  vi.mocked(f.client.wait).mockImplementation(async (id) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return { ...f.machine(id), maxUntil: end };
  });
  const placed = f.place();
  await vi.advanceTimersByTimeAsync(3000);
  const run = await placed;
  expect(run?.maxUntil).toBe(end);
  await run!.finish(false);
  await f.pool.shutdown();
});

it("gives remote attach and SSH a fresh budget after sign-in", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const credentials = Promise.withResolvers<void>();
  const plan = await f.input.adapter.workerLaunch();
  f.workerLaunch.mockImplementation(async () => {
    await credentials.promise;
    return plan;
  });
  const result = f.place();
  await vi.advanceTimersByTimeAsync(2500);
  expect(timeout).not.toHaveBeenCalled();
  credentials.resolve();
  const run = await result;
  expect(timeout).toHaveBeenCalledWith(35000);
  await run!.finish(false);
});

it("reports a records read error and survives a refused background list", async () => {
  const f = fixture();
  const report = vi.fn();
  const pool = new WorkerPlacement(f.client, f.available, f.ssh, process.execPath, { report });
  vi.spyOn(pool, "canPlace", "get").mockReturnValue(true);
  vi.spyOn(f.client, "list").mockRejectedValue(new Error("unreachable"));
  await expect(pool.sweep(vi.fn())).resolves.toBeUndefined();
  expect(f.client.list).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledOnce();
});

it("disables all placement work when the socket is missing", async () => {
  const f = fixture();
  vi.mocked(f.available).mockClear();
  vi.spyOn(f.pool, "canPlace", "get").mockReturnValue(false);
  expect(await f.place()).toBeUndefined();
  expect(f.available).not.toHaveBeenCalled();
  expect(f.workerLaunch).not.toHaveBeenCalled();
  expect(f.client.status).not.toHaveBeenCalled();
});

it("retires an unreachable worker promptly without waiting for a stalled remote cleanup", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const run = await f.place();
  f.close.mockReturnValueOnce(Promise.withResolvers<{ empty: boolean; oom: boolean }>().promise);
  vi.mocked(f.client.release).mockRejectedValue(new Error("offline"));
  vi.mocked(f.client.get).mockRejectedValue(new Error("offline"));
  const stopped = vi.fn();
  const finish = run!.finish(true).then((end) => {
    stopped();
    return end;
  });
  await vi.advanceTimersByTimeAsync(cleanupMs);
  expect(stopped).toHaveBeenCalledOnce();
  expect((await finish).unproven).toBeDefined();
  expect(f.client.release).toHaveBeenCalledOnce();
  await f.pool.shutdown();
  await vi.advanceTimersByTimeAsync(60000);
  expect(f.client.extend).not.toHaveBeenCalled();
});

it("stops an opener without waiting for a pending attachment", async () => {
  const f = fixture();
  const controller = new AbortController();
  const gate = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    await gate.promise;
    return f.machine(id);
  });
  const placing = f.pool.place({ ...f.input, signal: controller.signal });
  await vi.waitFor(() => expect(f.client.create).toHaveBeenCalledOnce());
  controller.abort();
  expect(await placing).toBeUndefined();
  gate.resolve();
  await vi.waitFor(() => expect(f.client.release).toHaveBeenCalledOnce());
});

it("credits a resident warm engine against its live reservation", async () => {
  const f = fixture();
  f.available.mockReturnValue(1.5 * allowance + computerReserve);
  await f.pool.place({ ...f.input, warm: true });
  const memory = new GroupMemory();
  memory.sample("anon " + allowance);
  f.pool.memory.track(f.input.runId, memory);
  expect(await f.place()).toBeUndefined();
  expect(f.workerLaunch).not.toHaveBeenCalled();
});

it.each(["read", "renewal"])(
  "restores placement after a failed renewal on the next successful %s",
  async (proof) => {
    vi.useFakeTimers();
    const report = vi.fn();
    const f = fixture(report);
    const run = await f.place();
    f.status.ready = 0;
    f.status.poolStarting = 1;
    const refused = new PccRefusal("unavailable", false);
    vi.mocked(f.client.extend).mockRejectedValueOnce(refused);
    vi.mocked(f.client.get).mockRejectedValueOnce(refused);
    if (proof === "read") vi.mocked(f.client.extend).mockRejectedValueOnce(refused);
    await vi.advanceTimersByTimeAsync(20000);
    await expectWaiting(f);
    await vi.advanceTimersByTimeAsync(20000);
    const next = await f.place();
    expect(next).toBeDefined();
    expect(f.client.create).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("unavailable"));
    await Promise.all([run!.finish(false), next!.finish(false)]);
  },
);

it("cancels a queued run before the worker being ordered arrives", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.worker.memoryMiB = 3072;
  f.status.ready = 1;
  const ready = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    await ready.promise;
    return f.machine(id);
  });
  const a = f.place();
  await vi.advanceTimersByTimeAsync(1);
  const stop = new AbortController();
  const b = f.pool.place({ ...f.input, signal: stop.signal });
  await vi.advanceTimersByTimeAsync(30_000);
  stop.abort();
  ready.resolve();
  expect(await b).toBeUndefined();
  expect(f.client.create).toHaveBeenCalledOnce();
  await (await a)!.finish(false);
});

it("reports a status refusal once even across repeated starts", async () => {
  const report = vi.fn();
  const f = fixture(report);
  vi.mocked(f.client.status).mockRejectedValue(new PccRefusal("workers-off", false));
  await f.place();
  await f.place();
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("workers-off"));
});

it("retries closure when the socket returns without a filesystem notification", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const run = await f.place();
  f.close.mockResolvedValueOnce({ empty: false, oom: false });
  const socket = vi.spyOn(f.pool, "canPlace", "get").mockReturnValue(false);
  const { unproven } = await run!.finish(false);
  const done = vi.fn();
  void unproven!.then(done);
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.client.release).not.toHaveBeenCalled();
  socket.mockReturnValue(true);
  vi.mocked(f.client.release).mockResolvedValueOnce({ state: "released" });
  await vi.advanceTimersByTimeAsync(2000);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(done).toHaveBeenCalledOnce();
  expect(f.client.release).toHaveBeenCalledTimes(2);
});

it("never creates with a released ID after losing the create reply", async () => {
  const f = fixture();
  vi.mocked(f.client.create).mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
  expect(await f.pool.place({ ...f.input, progress: f.freeRoom })).toBeUndefined();
  const released = vi.mocked(f.client.create).mock.calls[0]![0];
  expect(f.client.release).toHaveBeenCalledExactlyOnceWith(released, expect.any(AbortSignal));
  const next = await f.place();
  expect(vi.mocked(f.client.create).mock.calls[1]![0]).not.toBe(released);
  await next!.finish(false);
});

async function onLinux(
  test: (paths: { home: string; shared: string; local: string; socket: string }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "pcc-"));
  const home = join(root, "home");
  const socket = join(root, "api.sock");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(existsSync).mockImplementation((path) =>
      fs.existsSync(path === pccSocket ? socket : path),
    );
    await mkdir(join(root, "computer"));
    vi.stubEnv("PCC_PRIVATE_DIR", join(root, "computer"));
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    await test({
      home,
      socket,
      shared: join(home, "private", "workers", "runner"),
      local: join(root, "computer", "opensteer", "workers", "runner"),
    });
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.mocked(existsSync).mockReset();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

it.each(["missing", "relative", "file", "absent"])(
  "turns placement off when PCC_PRIVATE_DIR is %s",
  async (mode) => {
    await onLinux(async ({ home, socket, shared }) => {
      const report = vi.fn();
      vi.stubEnv("PCC_PRIVATE_DIR", undefined);
      expect(WorkerPlacement.onComputer("runner", undefined, report)).toBeUndefined();
      expect(report).not.toHaveBeenCalled();
      await writeFile(socket, "");
      vi.stubEnv(
        "PCC_PRIVATE_DIR",
        mode === "relative" ? "." : mode === "file" ? socket : mode === "absent" ? home : undefined,
      );
      expect(WorkerPlacement.onComputer("runner", undefined, report)).toBeUndefined();
      expect(existsSync(shared)).toBe(false);
      expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("PCC_PRIVATE_DIR"));
    });
  },
);

it("sweeps and places when the PCC socket appears after a cold start with no records", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await onLinux(async ({ socket, shared, local }) => {
    const report = vi.fn();
    const id = randomUUID();
    const list = vi.spyOn(PccClient.prototype, "list").mockResolvedValue([{ id }]);
    const release = vi
      .spyOn(PccClient.prototype, "release")
      .mockResolvedValue({ state: "released", accessClosed: true });
    vi.spyOn(PccClient.prototype, "status").mockResolvedValue(f.status);
    vi.spyOn(PccClient.prototype, "create").mockImplementation(async (workerId) =>
      f.machine(workerId),
    );
    vi.spyOn(sshLaunch, "pinnedSsh").mockImplementation(f.ssh);
    const pool = WorkerPlacement.onComputer("runner", f.available, report)!;
    expect(pool).toBeDefined();
    try {
      await pool.sweep(vi.fn());
      expect(await pool.place(f.input)).toBeUndefined();
      expect(f.available).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      await writeFile(socket, "");
      await vi.advanceTimersByTimeAsync(2000);
      expect(release).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
      const run = await pool.place(f.input);
      expect(run).toBeDefined();
      expect(await readdir(local)).toEqual([expect.stringContaining(f.input.runId)]);
      expect(existsSync(shared)).toBe(false);
      await run!.finish(false);
      await vi.advanceTimersByTimeAsync(60000);
      expect(list).toHaveBeenCalledOnce();
      expect(report).not.toHaveBeenCalled();
    } finally {
      await pool.shutdown();
    }
  });
});

it("recovers multiple private markers for one worker and removes them only after proof", async () => {
  vi.useFakeTimers();
  await onLinux(async ({ socket, local }) => {
    const id = randomUUID();
    const attempts = [1, 2].map(() => ({
      threadId: createId("thread"),
      runId: createId("run"),
      bindingGeneration: 2,
    }));
    await mkdir(local, { recursive: true });
    for (const attempt of attempts) {
      await writeFile(join(local, [id, attempt.runId, 2, attempt.threadId].join(".")), "");
    }
    const pool = WorkerPlacement.onComputer("runner")!;
    vi.spyOn(PccClient.prototype, "list").mockResolvedValue([{ id }]);
    const release = vi
      .spyOn(PccClient.prototype, "release")
      .mockResolvedValue({ state: "released", accessClosed: true });
    const proofs: Promise<void>[] = [];
    const hold = vi.fn((_attempt: unknown, proof: Promise<void>) => {
      proofs.push(proof);
    });
    try {
      await pool.sweep(hold);
      expect(hold.mock.calls.map(([attempt]) => attempt)).toEqual(expect.arrayContaining(attempts));
      expect(release).not.toHaveBeenCalled();
      expect(await readdir(local)).toHaveLength(2);
      await writeFile(socket, "");
      await vi.advanceTimersByTimeAsync(2000);
      await Promise.all(proofs);
      expect(release).toHaveBeenCalledTimes(1);
      expect(release.mock.calls[0]![0]).toBe(id);
      expect(await readdir(local)).toEqual([]);
    } finally {
      await pool.shutdown();
    }
  });
});

it("backs off unproven releases to a minute and resets after a socket outage", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const run = await f.place();
  f.close.mockResolvedValueOnce({ empty: false, oom: false });
  const release = vi.mocked(f.client.release).mockResolvedValue({ state: "released" });
  const { unproven } = await run!.finish(false);
  const done = vi.fn();
  void unproven!.then(done);
  expect(release).toHaveBeenCalledOnce();
  for (const seconds of [2, 4, 8, 16, 32, 60, 60]) {
    const calls = release.mock.calls.length;
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(release).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1);
    expect(release).toHaveBeenCalledTimes(calls + 1);
  }
  const socket = vi.spyOn(f.pool, "canPlace", "get").mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(6000);
  expect(release).toHaveBeenCalledTimes(8);
  socket.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(release).toHaveBeenCalledTimes(9);
  expect(done).not.toHaveBeenCalled();
  release.mockResolvedValue({ state: "released", accessClosed: true });
  await vi.advanceTimersByTimeAsync(2000);
  expect(done).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60000);
  expect(release).toHaveBeenCalledTimes(10);
});

it("starts a relay only for a reserved worker, forwards it, and closes it after the engine", async () => {
  const f = fixture();
  const order: string[] = [];
  const relayClose = vi.fn(async () => {
    order.push("relay");
  });
  f.close.mockImplementation(async () => {
    order.push("engine");
    return { empty: true, oom: false };
  });
  const relay = vi.fn(async () => ({
    url: "http://127.0.0.1:4100",
    environment: {
      CLAUDE_CODE_OAUTH_TOKEN: "placeholder",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:4100",
    },
    failure: () => ({ message: "Opensteer could not renew it just now.", signedOut: false }),
    close: relayClose,
  }));
  f.workerLaunch.mockResolvedValue({
    credentials: {},
    executable: "/usr/bin/engine",
    links: [],
    store: "/home/user",
    homeVariable: "TEST",
    relay,
  });
  // A Run that stays local before any reservation never starts one.
  f.available.mockReturnValue(4 * allowance);
  expect(await f.place()).toBeUndefined();
  expect(relay).not.toHaveBeenCalled();
  f.available.mockReturnValue(0);
  const placed = await f.place();
  expect(relay).toHaveBeenCalledTimes(1);
  expect(placed!.command.credentials).toEqual({
    CLAUDE_CODE_OAUTH_TOKEN: "placeholder",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:4100",
  });
  expect(placed!.command.relay).toBeUndefined();
  // The session reads the relay's failure in-process; it never goes to the worker.
  expect(placed!.command.signInFailure?.()).toEqual({
    message: "Opensteer could not renew it just now.",
    signedOut: false,
  });
  const started = f.start.mock.calls[0] as unknown as [{ urls: string[] }];
  expect(started[0].urls).toEqual(["browser", "tools", "http://127.0.0.1:4100"]);
  expect(relayClose).not.toHaveBeenCalled();
  await placed!.finish(false);
  expect(order).toEqual(["engine", "relay"]);
  // A worker that never becomes ready closes the relay with it.
  f.start.mockImplementationOnce(() => ({
    ready: Promise.reject(new Error("no SSH")),
    close: f.close,
    wrap: (launch: HarnessProcessLaunch) => launch,
  }));
  expect(await f.pool.place({ ...f.input, progress: f.freeRoom })).toBeUndefined();
  await vi.waitFor(() => expect(relayClose).toHaveBeenCalledTimes(2));
});

it("keeps in-flight reservations at their launch size while new starts learn from peaks and OOMs", async () => {
  const f = fixture();
  f.available.mockReturnValue(allowance + computerReserve);
  const first = createId("run");
  expect(await f.pool.place({ ...f.input, runId: first })).toBeUndefined();
  for (let i = 0; i < 10; i++)
    f.pool.memory.finished(createId("run"), "test", allowance / 4, false, undefined, allowance);
  const remote = await f.place();
  expect(remote).toBeDefined();
  f.pool.memory.finished(first, "test", allowance / 4, false);
  expect(await f.place()).toBeUndefined();
  f.pool.memory.finished(f.input.runId, "test", undefined, true);
  f.available.mockReturnValue(600 * MiB + computerReserve);
  const afterKill = await f.place();
  expect(afterKill).toBeDefined();
  await Promise.all([remote!.finish(false), afterKill!.finish(false)]);
});

it("applies observed allowance changes even when a held worker has room", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const first = await f.place();
  f.status.ready = 0;
  f.status.poolStarting = 1;
  f.memoryBytes.mockResolvedValueOnce(allowance).mockRejectedValueOnce(new Error("offline"));
  await expectWaiting(f);
  await expectWaiting(f);
  f.status.limit = 0;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await f.place()).toBeUndefined();
  f.status.limit = f.status.active = 1;
  f.status.expiresAt = new Date(Date.now() + 60000).toISOString();
  await vi.advanceTimersByTimeAsync(15000);
  const last = await f.place();
  expect(last?.maxUntil).toBe(f.status.expiresAt);
  await last!.finish(false);
  await vi.advanceTimersByTimeAsync(45000);
  expect(await f.place()).toBeUndefined();
  f.status.expiresAt = null;
  await vi.advanceTimersByTimeAsync(15_000);
  const other = await f.place();
  expect(other).toBeDefined();
  expect(f.client.create).toHaveBeenCalledOnce();
  await Promise.all([first!.finish(false), other!.finish(false)]);
});

it("cancels idle release for a follow-up and starts a fresh window at its proven end", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await (await f.place())!.finish(false);
  await vi.advanceTimersByTimeAsync(89_999);
  f.status.ready = 0;
  const next = await f.place();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(f.client.create).toHaveBeenCalledOnce();
  expect(f.client.release).not.toHaveBeenCalled();
  await next!.finish(false);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("does not add a run if the idle release wins the race with the memory read", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await (await f.place())!.finish(false);
  f.status.ready = 0;
  f.status.poolStarting = 1;
  await vi.advanceTimersByTimeAsync(89_500);
  const sample = Promise.withResolvers<number>();
  f.memoryBytes.mockReturnValueOnce(sample.promise);
  const next = f.place();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.memoryBytes).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(500);
  sample.resolve(2 * allowance);
  await vi.advanceTimersByTimeAsync(capacityWaitMs);
  expect(await next).toBeUndefined();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("releases a lost race for the last ready worker at the attachment deadline", async () => {
  const f = fixture();
  const attach = new AbortController();
  const timeout = AbortSignal.timeout;
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === 15_000 ? attach.signal : timeout(ms),
  );
  vi.mocked(f.client.create).mockImplementation(async (id) => ({
    ...f.machine(id),
    state: "starting",
  }));
  vi.mocked(f.client.wait).mockImplementation(async (id, _version, _seconds, signal) => {
    attach.abort();
    signal.throwIfAborted();
    return f.machine(id);
  });
  expect(await f.pool.place({ ...f.input, progress: f.freeRoom })).toBeUndefined();
  expect(f.ssh).not.toHaveBeenCalled();
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("reports one decision per run with distinct local, refusal and fallback reasons", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.available.mockReturnValueOnce(allowance + computerReserve);
  await f.place();
  f.status.ready = 0;
  f.status.poolStarting = 1;
  for (const active of [0, f.status.limit]) {
    f.status.active = active;
    const waiting = f.place();
    await vi.advanceTimersByTimeAsync(capacityWaitMs);
    expect(await waiting).toBeUndefined();
  }
  f.status.available = false;
  await vi.advanceTimersByTimeAsync(15000);
  f.pool.enabled();
  await vi.advanceTimersByTimeAsync(1);
  await f.place();
  await f.pool.place({ ...f.input, cwd: "/tmp/messages" });
  expect(f.log.mock.calls.map(([event, fields]) => [event, fields.outcome, fields.reason])).toEqual(
    [
      ["run.placement", "local", "headroom"],
      ["run.placement", "fallback", "none-ready"],
      ["run.placement", "fallback", "worker-limit"],
      ["run.placement", "fallback", "unavailable"],
      ["run.placement", "fallback", "unavailable"],
    ],
  );
});

it("only shows placement while checking, then names the actual destination", async () => {
  const f = fixture();
  const progress = vi.fn();
  f.available.mockReturnValueOnce(allowance + computerReserve);
  await f.pool.place({ ...f.input, progress });
  expect(progress).not.toHaveBeenCalled();
  await f.pool.place({ ...f.input, progress: vi.fn(f.freeRoom), cwd: "/tmp/messages" });
  const run = await f.pool.place({ ...f.input, progress });
  await run!.finish(false);
  expect(progress.mock.calls.flat()).toEqual(["checking", "worker"]);
});

it("orders enough ready workers for the line and queues overflow until a slot opens", async () => {
  const f = fixture();
  f.status.ready = 4;
  f.status.limit = 4;
  f.status.worker.memoryMiB = 8192;
  f.memoryBytes.mockResolvedValue(7800 * MiB);
  const attach = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    await attach.promise;
    return f.machine(id);
  });
  const starts = Array.from({ length: 17 }, () => f.place());
  await vi.waitFor(() => expect(f.client.create).toHaveBeenCalledTimes(4));
  const extra = vi.fn();
  void starts[16]!.then(extra);
  expect(extra).not.toHaveBeenCalled();
  expect(f.client.status).toHaveBeenCalledOnce();
  attach.resolve();
  const runs = await Promise.all(starts.slice(0, 16));
  expect(runs.filter(Boolean)).toHaveLength(16);
  f.memoryBytes.mockResolvedValue(8192 * MiB);
  await runs.shift()!.finish(false);
  const next = await starts[16];
  expect(next).toBeDefined();
  await Promise.all([...runs, next].map((r) => r?.finish(false)));
  expect(f.client.release).toHaveBeenCalledTimes(3);
  await f.pool.shutdown();
  expect(f.client.release).toHaveBeenCalledTimes(4);
});

it("charges unused memory even after prompt dispatch, then credits the worker's current usage", async () => {
  const f = fixture();
  const a = await f.place();
  f.status.ready = 0;
  const options = f.start.mock.calls[0] as unknown as [sshLaunch.WorkerStart];
  const memory = options[0].memory!;
  f.memoryBytes.mockResolvedValue(allowance + workerReserve);
  memory.sample("anon " + allowance / 4);
  await expectWaiting(f);
  memory.sample("anon " + allowance);
  f.memoryBytes.mockResolvedValue(2048 * MiB + workerReserve);
  const b = await f.place();
  expect(b).toBeDefined();
  await Promise.all([a!.finish(false), b!.finish(false)]);
});

it("admits a check of an engine as a run is admitted, and counts each against the other", async () => {
  const f = fixture();
  const check = 512 * MiB;
  f.available.mockReturnValue(computerReserve + check - 1);
  expect(f.pool.reserveCheck(check)).toBeUndefined();
  f.available.mockReturnValue(computerReserve + allowance + check - 1);
  const reserved = f.pool.reserveCheck(check)!;
  // Alone, the run would fit on the computer. Beside the check it goes to a worker.
  const placed = await f.place();
  expect(placed).toBeDefined();
  await placed!.finish(false);
  // What the check already uses is no longer part of what is available.
  const memory = new GroupMemory();
  memory.sample("anon " + check);
  reserved.track(memory);
  f.available.mockReturnValue(computerReserve + allowance);
  expect(await f.place()).toBeUndefined();
  f.available.mockReturnValue(computerReserve + allowance + check - 1);
  expect(f.pool.reserveCheck(check)).toBeUndefined();
  reserved.release();
});

it("counts an engine held to renew a sign-in beside the runs on the computer", async () => {
  const f = fixture();
  const check = 512 * MiB;
  f.available.mockReturnValue(computerReserve + check);
  const renewal = Promise.withResolvers<void>();
  void trackSignInRenewal(renewal.promise);
  expect(f.pool.reserveCheck(check)).toBeUndefined();
  f.available.mockReturnValue(computerReserve + check + 128 * MiB);
  f.pool.reserveCheck(check)!.release();
  renewal.resolve();
  await vi.waitFor(() => expect(signInRenewalsUnderWay()).toEqual([]));
  f.available.mockReturnValue(computerReserve + check);
  expect(f.pool.reserveCheck(check)).toBeDefined();
});

it("starts no check of an engine while a run waits for room, and gives that run the check's", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.active = f.status.limit;
  f.available.mockReturnValue(computerReserve + allowance);
  const check = f.pool.reserveCheck(512 * MiB)!;
  const progress = vi.fn();
  const placing = f.pool.place({ ...f.input, progress });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  // The run is first in line, whatever is free.
  f.available.mockReturnValue(computerReserve + 2 * 512 * MiB);
  expect(f.pool.reserveCheck(512 * MiB)).toBeUndefined();
  f.available.mockReturnValue(computerReserve + allowance);
  check.release();
  await vi.advanceTimersByTimeAsync(250);
  expect(await placing).toBeUndefined();
  expect(progress.mock.calls.flat()).toEqual(["waiting", "local"]);
  await f.pool.shutdown();
});

it("boots siblings concurrently, frees a cancelled reservation and shuts down during SSH", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = f.status.limit = 1;
  const stop = new AbortController();
  f.start.mockImplementation(() => ({
    ready: new Promise(() => {}),
    close: f.close,
    wrap: f.input.contain,
  }));
  const first = f.pool.place({ ...f.input, signal: stop.signal });
  const rest = [f.place(), f.place()];
  await vi.advanceTimersByTimeAsync(1);
  expect(f.start).toHaveBeenCalledTimes(2);
  stop.abort();
  expect(await first).toBeUndefined();
  await vi.advanceTimersByTimeAsync(250);
  expect(f.start).toHaveBeenCalledTimes(3);
  expect(f.close).toHaveBeenCalledOnce();
  await f.pool.shutdown();
  expect(await Promise.all(rest)).toEqual([undefined, undefined]);
  expect(f.close).toHaveBeenCalledTimes(3);
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("requeues one short bootstrap, then waits locally only to the original deadline", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const progress = vi.fn();
  f.start.mockImplementation((input) => {
    input.memory!.sample("", workerReserve);
    return {
      ready: new Promise<void>((resolve) => setTimeout(resolve, 1200)),
      close: f.close,
      wrap: f.input.contain,
    };
  });
  const run = f.pool.place({ ...f.input, progress });
  await vi.advanceTimersByTimeAsync(capacityWaitMs - 1);
  expect(f.start).toHaveBeenCalledTimes(2);
  expect(f.close).toHaveBeenCalledTimes(2);
  expect(f.client.release).toHaveBeenCalledTimes(2);
  expect(progress).toHaveBeenLastCalledWith("waiting");
  await vi.advanceTimersByTimeAsync(1);
  expect(await run).toBeUndefined();
  expect(progress).toHaveBeenLastCalledWith("local");
  expect(f.pool.memory.required("test")).toBe(computerReserve + 2 * allowance);
});

it("uses a successful attachment when its sibling fails in the same tick", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = 2;
  vi.mocked(f.client.create).mockRejectedValueOnce(new Error("unavailable"));
  const pending = [f.place(), f.place(), f.place()];
  await vi.advanceTimersByTimeAsync(1);
  expect(f.start).toHaveBeenCalledTimes(3);
  expect(f.client.release).toHaveBeenCalledOnce();
  const runs = await Promise.all(pending);
  await Promise.all(runs.map((run) => run!.finish(false)));
  await f.pool.shutdown();
});

it.each([
  { ready: 2, runs: 10, memoryMiB: 4096 },
  { ready: 4, runs: 5, memoryMiB: 16384 },
])(
  "limits orders to ready supply and queued demand, then closes them on shutdown ($runs runs)",
  async ({ ready, runs, memoryMiB }) => {
    vi.useFakeTimers();
    const f = fixture();
    f.status.ready = ready;
    f.status.limit = 4;
    f.status.worker = { memoryMiB, vcpus: 1 };
    const gate = Promise.withResolvers<void>();
    vi.mocked(f.client.create).mockImplementation(async (id) => {
      await gate.promise;
      return f.machine(id);
    });
    const pending = Array.from({ length: runs }, () => f.place());
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.client.create).toHaveBeenCalledTimes(2);
    await f.pool.shutdown();
    gate.resolve();
    await Promise.all(pending);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.start).not.toHaveBeenCalled();
    expect(f.client.release).toHaveBeenCalledTimes(2);
  },
);

it("checks a fresh bootstrap's real headroom before dispatching opening reservations", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 1;
  f.start.mockImplementation((input) => {
    input.memory!.sample("", allowance + workerReserve);
    return { ready: Promise.resolve(), close: f.close, wrap: f.input.contain };
  });
  const starts = Promise.all([f.place(), f.place()]);
  await vi.advanceTimersByTimeAsync(capacityWaitMs);
  const [a, b] = await starts;
  expect(a).toBeDefined();
  expect(b).toBeUndefined();
  expect(f.log).toHaveBeenCalledWith(
    "run.placement",
    expect.objectContaining({ reason: "worker-memory" }),
  );
  await a!.finish(false);
  await f.pool.shutdown();
});

it("reserves each overlapping run and never learns an aggregate as one engine", async () => {
  const f = fixture();
  f.available.mockReturnValue(2 * allowance + computerReserve);
  const group = new GroupMemory();
  group.shared = true;
  const ids = [createId("run"), createId("run")];
  for (const runId of ids) {
    expect(await f.pool.place({ ...f.input, runId })).toBeUndefined();
    f.pool.memory.track(runId, group);
  }
  expect(f.pool.memory.required("test")).toBe(3 * allowance + computerReserve);
  group.sample("anon " + 2000 * MiB);
  expect(f.pool.memory.required("test")).toBe(3 * allowance + computerReserve - 2000 * MiB);
  for (const id of ids) f.pool.memory.finished(id, "test", group.peak!.workingBytes, false);
  expect(f.pool.memory.required("test")).toBe(allowance + computerReserve);
});

it("caps even a worker whose runs look very small", async () => {
  const f = fixture();
  f.status.worker.memoryMiB = 65536;
  f.memoryBytes.mockResolvedValue(65536 * MiB);
  const first = await f.place();
  f.status.ready = 0;
  f.status.limit = 1;
  const stop = new AbortController();
  const burst = Promise.all(
    Array.from({ length: 27 }, () => f.pool.place({ ...f.input, signal: stop.signal })),
  );
  await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(8), { timeout: 5000 });
  stop.abort();
  const rest = await burst;
  const live = [first, ...rest].filter(Boolean);
  expect(live).toHaveLength(workerRunLimit());
  await Promise.all(live.map((run) => run!.finish(false)));
  await f.pool.shutdown();
});

it("joins refused SSH cleanup on shutdown while local fallback proceeds", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const cleanup = Promise.withResolvers<{ empty: boolean; oom: boolean }>();
  f.close.mockReturnValueOnce(cleanup.promise);
  f.start.mockImplementationOnce(() => {
    f.available.mockReturnValue(8 * allowance);
    return { ready: Promise.reject(new Error("refused")), close: f.close, wrap: f.input.contain };
  });
  const placing = f.place();
  await vi.advanceTimersByTimeAsync(1);
  expect(await placing).toBeUndefined();
  expect(f.close).toHaveBeenCalledOnce();
  const done = vi.fn();
  const closing = f.pool.shutdown().then(done);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.client.release).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  cleanup.resolve({ empty: true, oom: false });
  await closing;
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("syncs the marker during SSH startup and forgets it if the handshake then fails", async (t) => {
  const records = await mkdtemp(join(tmpdir(), "runner-marker-"));
  t.onTestFinished(() => rm(records, { force: true, recursive: true }));
  const f = fixture();
  const pool = new WorkerPlacement(f.client, f.available, f.ssh, records);
  vi.spyOn(pool, "canPlace", "get").mockReturnValue(true);
  pool.memory.reserveLocal(createId("run"), "other");
  const ready = Promise.withResolvers<void>();
  f.start.mockReturnValueOnce({ ready: ready.promise, close: f.close, wrap: f.input.contain });
  const mark = vi.fn();
  const placing = pool.place({ ...f.input, mark });
  await vi.waitFor(() => expect(mark).toHaveBeenCalledWith("markerSynced"));
  expect(await readdir(records)).toHaveLength(1);
  expect(mark).not.toHaveBeenCalledWith("bootstrapReady");
  f.available.mockReturnValue(8 * allowance);
  ready.reject(new Error("dropped"));
  expect(await placing).toBeUndefined();
  await vi.waitFor(async () => expect(await readdir(records)).toHaveLength(0));
  expect(f.client.release).toHaveBeenCalledOnce();
  await pool.shutdown();
});

it("reuses a healthy worker without Account and cancels only the waiting caller", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const first = await f.place();
  vi.mocked(f.client.status).mockRejectedValue(new Error("Account offline"));
  const sample = Promise.withResolvers<number>();
  f.memoryBytes.mockReturnValueOnce(sample.promise);
  const stop = new AbortController();
  const stopped = f.pool.place({ ...f.input, signal: stop.signal });
  const other = f.place();
  await vi.advanceTimersByTimeAsync(1);
  stop.abort();
  expect(await stopped).toBeUndefined();
  expect(f.memoryBytes).toHaveBeenCalledOnce();
  sample.resolve(4096 * MiB);
  const b = await other;
  expect(b).toBeDefined();
  expect(f.client.status).toHaveBeenCalledTimes(2);
  await Promise.all([first!.finish(false), b!.finish(false)]);
  await f.pool.shutdown();
});

it("bounds a half-open memory probe and tries that worker again on the next run", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const first = await f.place();
  f.status.ready = 0;
  f.status.poolStarting = 1;
  f.memoryBytes.mockReturnValueOnce(new Promise(() => {}));
  const blocked = expectWaiting(f);
  await vi.advanceTimersByTimeAsync(1501);
  expect(await blocked).toBeUndefined();
  const b = await f.place();
  expect(b).toBeDefined();
  expect(f.client.create).toHaveBeenCalledOnce();
  await Promise.all([first!.finish(false), b!.finish(false)]);
  await f.pool.shutdown();
});

it("uses a held worker when its memory probe recovers while the head waits", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = f.status.limit = 1;
  const a = await f.place();
  f.memoryBytes.mockRejectedValueOnce(new Error("offline"));
  const next = f.place();
  await vi.advanceTimersByTimeAsync(250);
  const b = await next;
  expect(b).toBeDefined();
  expect(f.client.create).toHaveBeenCalledOnce();
  await Promise.all([a!.finish(false), b!.finish(false)]);
  await f.pool.shutdown();
});

it("does not spend a stale ready count on a second full opening", async () => {
  const f = fixture();
  f.status.ready = 1;
  f.status.worker.memoryMiB = 3072;
  const gate = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    await gate.promise;
    return f.machine(id);
  });
  const first = f.place();
  await vi.waitFor(() => expect(f.client.create).toHaveBeenCalledOnce());
  // A different reservation can also explain Account's active count.
  f.status.active = 1;
  await expectWaiting(f);
  expect(f.client.create).toHaveBeenCalledOnce();
  gate.resolve();
  await (await first)!.finish(false);
  await f.pool.shutdown();
});

it.each([0, 1])(
  "drops an idle worker as soon as the observed allowance falls to %i",
  async (limit) => {
    vi.useFakeTimers();
    const f = fixture();
    await (await f.place())!.finish(false);
    f.status.active = 2;
    f.status.limit = limit;
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.client.release).toHaveBeenCalledOnce();
    expect(await f.pool.enabled()).toBe(limit !== 0);
    await f.pool.shutdown();
  },
);

it("does not count a retiring idle worker against the next idle slot", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const release = Promise.withResolvers<{ state: "released"; accessClosed: true }>();
  vi.mocked(f.client.release).mockReturnValueOnce(release.promise);
  const a = await f.place();
  f.memoryBytes.mockResolvedValue(workerReserve);
  const b = await f.place();
  expect(f.client.create).toHaveBeenCalledTimes(2);
  await a!.finish(false);
  vi.mocked(f.client.extend).mockImplementationOnce(async (id) => ({
    ...f.machine(id),
    state: "ended",
  }));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.client.release).toHaveBeenCalledOnce();
  await b!.finish(false);
  expect(f.client.release).toHaveBeenCalledOnce();
  release.resolve({ state: "released", accessClosed: true });
  await f.pool.shutdown();
});

it("shows no connection before reservation and no placed decision for cancellation before launch", async () => {
  const f = fixture();
  const progress = vi.fn();
  f.start.mockReturnValueOnce({ ready: Promise.resolve(), close: f.close, wrap: f.input.contain });
  const gate = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementationOnce(async (id) => {
    await gate.promise;
    return f.machine(id);
  });
  const run = f.pool.place({ ...f.input, progress });
  await vi.waitFor(() => expect(f.client.create).toHaveBeenCalledOnce());
  expect(progress).not.toHaveBeenCalled();
  gate.resolve();
  const waiting = await run;
  expect(progress.mock.calls.flat()).toEqual(["checking"]);
  await waiting!.finish(false);
  expect(progress.mock.calls.flat()).toEqual(["checking", "local"]);
  expect(f.log.mock.calls.filter(([event]) => event === "run.placement")).toEqual([
    [
      "run.placement",
      expect.objectContaining({ outcome: "fallback", reason: "cancelled-before-launch" }),
    ],
  ]);
  expect(f.client.release).toHaveBeenCalledOnce();
});

it("charges a live peak locally without raising estimates on other machines", async () => {
  const f = fixture();
  f.available.mockReturnValue(8192 * MiB);
  await f.place();
  const memory = new GroupMemory();
  memory.sample("anon " + 2048 * MiB);
  f.pool.memory.track(f.input.runId, memory);
  const needed = f.pool.memory.required("test");
  expect(needed).toBe(computerReserve + allowance);
  f.available.mockReturnValue(needed - 1);
  const run = await f.place();
  expect(run).toBeDefined();
  await run!.finish(false);
  await f.pool.shutdown();
});

it("never gates admission on a status reply, remembers a failure and counts unmeasured starts", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const slow = Promise.withResolvers<typeof f.status>();
  vi.mocked(f.client.status).mockReturnValueOnce(slow.promise);
  expect(f.pool.enabled()).toBe(false);
  f.pool.memory.reserveLocal(f.input.runId, "test");
  expect(f.pool.memory.required("test")).toBe(2 * allowance + computerReserve);
  slow.reject(new Error("offline"));
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.pool.enabled()).toBe(false);
  expect(f.client.status).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(5001);
  expect(f.pool.enabled()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.pool.enabled()).toBe(true);
  f.available.mockReturnValue(allowance + computerReserve);
  const run = await f.place();
  expect(run).toBeDefined();
  await run!.finish(false);
  f.pool.memory.finished(f.input.runId, "test", undefined, false, false);
  expect(f.pool.memory.required("test")).toBe(allowance + computerReserve);
  await f.pool.shutdown();
});

it("uses all four booting workers as 16 staggered runs grow without oversubscribing a machine", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.worker.memoryMiB = 8192;
  f.status.ready = f.status.limit = 4;
  const attached = Promise.withResolvers<void>();
  vi.mocked(f.client.status).mockImplementation(async () => ({ ...f.status }));
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    f.status.active++;
    f.status.ready--;
    return { ...f.machine(id), state: "starting" };
  });
  vi.mocked(f.client.wait).mockImplementation(async (id) => {
    await attached.promise;
    return f.machine(id);
  });
  const machines = new Map<string, GroupMemory[]>();
  f.ssh.mockImplementation(async (...args: unknown[]) => {
    const groups: GroupMemory[] = [];
    machines.set(String(args[0]), groups);
    return {
      start: (input: sshLaunch.WorkerStart) => {
        groups.push(input.memory!);
        input.memory!.sample("anon " + 128 * MiB, 7800 * MiB);
        return f.start(input);
      },
      memoryBytes: async () =>
        7800 * MiB - groups.reduce((sum, g) => sum + (g.exit?.workingBytes ?? 0), 0),
      idle: f.idle,
      close: async () => {},
    };
  });
  const burst = [];
  for (let i = 0; i < 16; i++) {
    burst.push(f.pool.place({ ...f.input, runId: createId("run") }));
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(f.client.create).toHaveBeenCalledTimes(4);
  attached.resolve();
  const runs = await Promise.all(burst);
  expect(runs.filter(Boolean)).toHaveLength(16);
  expect(machines.size).toBe(4);
  for (const groups of machines.values()) {
    expect(groups).toHaveLength(4);
    for (const group of groups) {
      group.sample("anon " + 1400 * MiB);
      expect(groups.reduce((total, g) => total + g.exit!.workingBytes, workerReserve)).toBeLessThan(
        7800 * MiB,
      );
    }
  }
  await Promise.all(runs.map((r) => r!.finish(false)));
  await f.pool.shutdown();
});

it("derives the worker cap from CPUs and bounded cleanup waves", () => {
  expect(workerRunLimit(1)).toBe(4);
  expect(workerRunLimit(2)).toBe(8);
  expect(workerRunLimit(4)).toBe(16);
  expect(workerRunLimit(128)).toBe(20);
});

it("tries another ready worker before falling back when bootstrap RAM is short", async () => {
  const f = fixture();
  f.start.mockImplementation((input) => {
    input.memory!.sample("", allowance + workerReserve);
    return { ready: Promise.resolve(), close: f.close, wrap: f.input.contain };
  });
  const [a, b] = await Promise.all([f.place(), f.place()]);
  expect(a && b).toBeDefined();
  expect(f.client.create).toHaveBeenCalledTimes(2);
  await Promise.all([a!.finish(false), b!.finish(false)]);
  await f.pool.shutdown();
});

it("waits for idle proof even when the last reserved run never launched", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const a = await f.place();
  f.start.mockReturnValueOnce({ ready: Promise.resolve(), close: f.close, wrap: f.input.contain });
  const b = await f.place();
  await a!.finish(false);
  const check = Promise.withResolvers<boolean>();
  f.idle.mockReturnValueOnce(check.promise);
  const ending = b!.finish(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.idle).toHaveBeenCalledOnce();
  const next = f.place();
  await vi.advanceTimersByTimeAsync(3900);
  expect(f.start).toHaveBeenCalledTimes(2);
  check.resolve(true);
  await ending;
  const c = await next;
  expect(c).toBeDefined();
  expect(f.client.create).toHaveBeenCalledOnce();
  await c!.finish(false);
  await f.pool.shutdown();
});

it("admits two local, eight on two workers and queues the remaining six in order", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.available.mockReturnValue(2 * allowance + computerReserve);
  f.status.ready = f.status.limit = 2;
  f.status.worker.memoryMiB = 8192;
  f.memoryBytes.mockResolvedValue(7800 * MiB);
  const labels = Array.from({ length: 16 }, () => vi.fn());
  const ids = labels.map(() => createId("run"));
  const admitted: number[] = [];
  const calls = labels.map((progress, i) =>
    f.pool.place({ ...f.input, runId: ids[i]!, progress }).then((run) => {
      admitted.push(i);
      return run;
    }),
  );
  await vi.advanceTimersByTimeAsync(500);
  expect(admitted.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(f.client.create).toHaveBeenCalledTimes(2);
  for (const label of labels.slice(10)) expect(label).toHaveBeenLastCalledWith("waiting");
  const live = await Promise.all(calls.slice(2, 10));
  expect(live.every(Boolean)).toBe(true);
  await live[0]!.finish(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(admitted.slice(10)).toEqual([10]);
  for (const i of [0, 1, 11, 12, 13]) {
    f.pool.memory.finished(ids[i]!, "test", undefined, false, false);
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(admitted.slice(10)).toEqual([10, 11, 12, 13, 14, 15]);
  expect(labels[10]!.mock.calls.flat()).toEqual(["waiting", "checking", "worker"]);
  expect(labels[11]!.mock.calls.flat()).toEqual(["waiting", "local"]);
  await Promise.all([...live.slice(1), await calls[10]].map((run) => run!.finish(false)));
  await f.pool.shutdown();
});

it("waits for a reported refill and never orders a cold boot when a pool worker is coming", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = 0;
  f.status.poolStarting = 1;
  vi.mocked(f.client.status).mockImplementation(async () => ({ ...f.status }));
  const progress = vi.fn();
  const placing = f.pool.place({ ...f.input, progress });
  await vi.advanceTimersByTimeAsync(49000);
  expect(f.client.create).not.toHaveBeenCalled();
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  f.status.poolStarting = 0;
  f.status.ready = 1;
  await vi.advanceTimersByTimeAsync(1250);
  const run = await placing;
  expect(run).toBeDefined();
  expect(progress.mock.calls.flat()).toEqual(["waiting", "checking", "worker"]);
  await run!.finish(false);
  await f.pool.shutdown();
});

it.each(["attached", "stopped", "local"])(
  "orders a cold worker only at capacity (%s)",
  async (outcome) => {
    vi.useFakeTimers();
    const f = fixture();
    f.status.ready = 0;
    const boot = Promise.withResolvers<void>();
    vi.mocked(f.client.create).mockImplementation(async (id) => ({
      ...f.machine(id),
      state: "starting",
    }));
    vi.mocked(f.client.wait).mockImplementation(async (id) => {
      await boot.promise;
      return f.machine(id);
    });
    const stop = new AbortController();
    const progress = vi.fn();
    const placing = f.pool.place({ ...f.input, signal: stop.signal, progress });
    await vi.advanceTimersByTimeAsync(43000);
    expect(progress.mock.calls.flat()).toEqual(["waiting"]);
    if (outcome === "stopped") stop.abort();
    if (outcome === "local") {
      f.available.mockReturnValue(computerReserve + allowance);
      await vi.advanceTimersByTimeAsync(250);
    }
    if (outcome !== "attached") expect(await placing).toBeUndefined();
    boot.resolve();
    const run = await placing;
    expect(f.client.create).toHaveBeenCalledOnce();
    if (outcome === "attached") {
      expect(progress.mock.calls.flat()).toEqual(["waiting", "checking", "worker"]);
      await run!.finish(false);
    } else expect(f.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await f.pool.shutdown();
    expect(f.client.release).toHaveBeenCalledOnce();
  },
);

it("starts locally at the capacity deadline and removes a cancelled waiter immediately", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.active = f.status.limit;
  const first = vi.fn();
  const stop = new AbortController();
  const a = f.pool.place({ ...f.input, progress: first, signal: stop.signal });
  const progress = vi.fn();
  const b = f.pool.place({ ...f.input, progress });
  await vi.advanceTimersByTimeAsync(1);
  stop.abort();
  expect(await a).toBeUndefined();
  expect(first.mock.calls.flat()).toEqual(["waiting", "local"]);
  await vi.advanceTimersByTimeAsync(capacityWaitMs - 2);
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await b).toBeUndefined();
  expect(progress.mock.calls.flat()).toEqual(["waiting", "local"]);
  expect(f.client.create).not.toHaveBeenCalled();
  expect(f.pool.memory.required("test")).toBe(2 * allowance + computerReserve);
});

it("starts on an otherwise idle computer even below the initial estimate", async () => {
  const f = fixture();
  f.status.ready = 0;
  f.pool.enabled();
  await Promise.resolve();
  f.pool.memory.finished(f.busy, "other", undefined, false);
  expect(await f.place()).toBeUndefined();
  expect(f.workerLaunch).not.toHaveBeenCalled();
  expect(f.client.create).not.toHaveBeenCalled();
});

it.each([
  ["an engine without a worker launch", { adapter: {} }],
  ["an engine not yet checked", {}],
])("starts %s at once on an idle computer despite a ready worker", async (_, override) => {
  vi.useFakeTimers();
  const f = fixture();
  f.pool.enabled();
  await vi.advanceTimersByTimeAsync(1);
  f.pool.memory.finished(f.busy, "other", undefined, false);
  f.workerLaunch.mockResolvedValue(undefined);
  const settled = vi.fn();
  void f.pool.place({ ...f.input, ...override }).then(settled);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(f.client.create).not.toHaveBeenCalled();
});

it("sends the first run to a ready or held worker when the computer is short of memory", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.pool.memory.finished(f.busy, "other", undefined, false);
  f.status.ready = 1;
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    f.status.ready = 0;
    return { ...f.machine(id), state: "starting" };
  });
  vi.mocked(f.client.wait).mockImplementation(async (id) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return f.machine(id);
  });
  const firstStart = f.place();
  await vi.advanceTimersByTimeAsync(3000);
  const first = await firstStart;
  expect(first).toBeDefined();
  await first!.finish(false);
  const second = await f.place();
  expect(second).toBeDefined();
  expect(f.client.create).toHaveBeenCalledOnce();
  await second!.finish(false);
  await f.pool.shutdown();
});

it("expires an unreachable agent's ready count and waits only for an actual local run", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.pool.enabled();
  await vi.advanceTimersByTimeAsync(1);
  vi.mocked(f.client.status).mockRejectedValue(new Error("offline"));
  await vi.advanceTimersByTimeAsync(30_000);
  const progress = vi.fn();
  const run = f.pool.place({ ...f.input, progress });
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.client.create).not.toHaveBeenCalled();
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  f.pool.memory.finished(f.busy, "other", undefined, false);
  await vi.advanceTimersByTimeAsync(250);
  expect(await run).toBeUndefined();
  expect(progress.mock.calls.flat()).toEqual(["waiting", "local"]);
});

it("keeps local starts spaced if permission expires while a burst waits", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.active = f.status.limit;
  f.status.expiresAt = new Date(Date.now() + 1000).toISOString();
  f.pool.enabled();
  await vi.advanceTimersByTimeAsync(0);
  const began = Date.now();
  const starts: number[] = [];
  const burst = Array.from({ length: 3 }, () =>
    f.pool
      .place({ ...f.input, runId: createId("run") })
      .then(() => starts.push(Date.now() - began)),
  );
  await vi.advanceTimersByTimeAsync(capacityWaitMs - 1);
  expect(starts).toEqual([]);
  await vi.advanceTimersByTimeAsync(6001);
  await Promise.all(burst);
  expect(starts).toEqual([capacityWaitMs, capacityWaitMs + 3000, capacityWaitMs + 6000]);
  expect(f.client.create).not.toHaveBeenCalled();
});

it("paces ten expired requests three seconds apart, re-reading memory for each", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.active = f.status.limit;
  f.pool.enabled();
  await vi.advanceTimersByTimeAsync(1);
  const began = Date.now();
  const admitted: number[][] = [];
  const runs = Array.from({ length: 10 }, (_, i) =>
    f.pool
      .place({ ...f.input, runId: createId("run"), adapter: {} })
      .then(() => admitted.push([i, Date.now() - began])),
  );
  await vi.advanceTimersByTimeAsync(capacityWaitMs - 1);
  expect(admitted).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(admitted).toEqual([[0, capacityWaitMs]]);
  f.available.mockClear();
  await vi.advanceTimersByTimeAsync(27000);
  await Promise.all(runs);
  expect(admitted).toEqual(runs.map((_, i) => [i, capacityWaitMs + i * 3000]));
  expect(f.available.mock.calls.length).toBeGreaterThanOrEqual(9);
  expect(f.client.create).not.toHaveBeenCalled();
});

it("keeps a smaller local run behind a blocked one and relieves a newly idle warm engine", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.pool.enabled();
  await vi.advanceTimersByTimeAsync(1);
  f.workerLaunch.mockResolvedValue(undefined);
  const progress = vi.fn();
  const relieve = vi.fn(async (_required: number) => {});
  const large = f.pool.place({ ...f.input, progress, relieve });
  await vi.advanceTimersByTimeAsync(500);
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  expect(relieve).toHaveBeenCalledWith(computerReserve + allowance);
  for (let i = 0; i < 8; i++)
    f.pool.memory.finished(createId("run"), "small", 200 * MiB, false, true, allowance);
  f.available.mockReturnValue(computerReserve + 512 * MiB);
  const admitted = vi.fn();
  const small = f.pool
    .place({ ...f.input, engine: "small", adapter: {}, runId: createId("run") })
    .then(admitted);
  await vi.advanceTimersByTimeAsync(500);
  expect(admitted).not.toHaveBeenCalled();
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  relieve.mockImplementation(async (required) => {
    f.available.mockReturnValue(required);
  });
  await vi.advanceTimersByTimeAsync(500);
  expect(await large).toBeUndefined();
  f.pool.memory.finished(f.input.runId, "test", undefined, false);
  await vi.advanceTimersByTimeAsync(250);
  await small;
  expect(admitted).toHaveBeenCalledOnce();
  expect(progress.mock.calls.flat()).toEqual(["waiting", "local"]);
  expect(f.client.create).not.toHaveBeenCalled();
});

it("starts a voice call at once while an earlier run waits for memory", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.pool.enabled();
  await vi.advanceTimersByTimeAsync(1);
  f.workerLaunch.mockResolvedValue(undefined);
  const stop = new AbortController();
  const progress = vi.fn();
  const waiting = f.pool.place({ ...f.input, signal: stop.signal, progress });
  await vi.advanceTimersByTimeAsync(500);
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  const call = vi.fn();
  expect(
    await f.pool.place({ ...f.input, voice: true, runId: createId("run"), progress: call }),
  ).toBeUndefined();
  expect(call).not.toHaveBeenCalled();
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  stop.abort();
  await waiting;
  expect(f.client.create).not.toHaveBeenCalled();
});

it("keeps the cold opener ahead of a later local-only run and a self-check, then retains its unused worker", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = 0;
  const boot = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    await boot.promise;
    return f.machine(id);
  });
  const first = f.place();
  await vi.advanceTimersByTimeAsync(1);
  f.available.mockReturnValue(computerReserve + allowance);
  expect(f.pool.reserveCheck(512 * MiB)).toBeUndefined();
  const stop = new AbortController();
  const progress = vi.fn();
  const later = f.pool.place({ ...f.input, warm: true, signal: stop.signal, progress });
  await vi.advanceTimersByTimeAsync(500);
  expect(await first).toBeUndefined();
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  stop.abort();
  await later;
  f.pool.memory.finished(f.input.runId, "test", undefined, false);
  boot.resolve();
  await vi.advanceTimersByTimeAsync(88000);
  expect(f.client.release).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.client.release).toHaveBeenCalledOnce();
  await f.pool.shutdown();
});

it("requests a cold worker as soon as a reported refill disappears", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = 0;
  f.status.poolStarting = 1;
  vi.mocked(f.client.status).mockImplementation(async () => ({ ...f.status }));
  const placing = f.place();
  await vi.advanceTimersByTimeAsync(1500);
  expect(f.client.create).not.toHaveBeenCalled();
  f.status.poolStarting = 0;
  await vi.advanceTimersByTimeAsync(1000);
  const placed = await placing;
  expect(f.client.create).toHaveBeenCalledOnce();
  await placed!.finish(false);
  await f.pool.shutdown();
});

it("gives a stalled SSH bootstrap at 58 seconds only the rest of the original wait", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = 0;
  f.status.poolStarting = 1;
  f.start.mockReturnValue({ ready: new Promise(() => {}), close: f.close, wrap: f.input.contain });
  const done = vi.fn();
  const run = f.place().then(done);
  await vi.advanceTimersByTimeAsync(58000);
  f.status.ready = 1;
  await vi.advanceTimersByTimeAsync(6999);
  expect(f.start).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await run;
  expect(done).toHaveBeenCalledWith(undefined);
  expect(f.close).toHaveBeenCalledOnce();
  await f.pool.shutdown();
});

it("awaits the bounded release of a worker still booting at shutdown", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = 0;
  const boot = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    await boot.promise;
    return f.machine(id);
  });
  vi.mocked(f.client.release).mockImplementation(async () => {
    await release.promise;
    return { state: "released", accessClosed: true };
  });
  const placing = f.place();
  await vi.advanceTimersByTimeAsync(1);
  const done = vi.fn();
  const closing = f.pool.shutdown().then(done);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.client.release).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
  release.resolve();
  await closing;
  boot.resolve();
  await placing;
  await vi.advanceTimersByTimeAsync(1);
  expect(f.client.release).toHaveBeenCalledOnce();
  expect(f.start).not.toHaveBeenCalled();
});

it("admits five reservations immediately when all five fit", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.worker.memoryMiB = 16384;
  f.status.limit = f.status.ready = 1;
  f.memoryBytes.mockResolvedValue(15 * 1024 * MiB);
  const runs = Array.from({ length: 5 }, () => f.place());
  await vi.advanceTimersByTimeAsync(1);
  expect(f.start).toHaveBeenCalledTimes(5);
  await Promise.all((await Promise.all(runs)).map((run) => run!.finish(false)));
  await f.pool.shutdown();
});

it("does not let a new arrival take an older waiter's just-freed worker slot", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 1;
  const [first, second] = await Promise.all([f.place(), f.place()]);
  const older = f.place();
  await vi.advanceTimersByTimeAsync(100);
  await second!.finish(false);
  const stop = new AbortController();
  const progress = vi.fn();
  const newer = f.pool.place({ ...f.input, signal: stop.signal, progress });
  await vi.advanceTimersByTimeAsync(200);
  expect(progress.mock.calls.flat()).toEqual(["waiting"]);
  const run = await older;
  expect(run).toBeDefined();
  stop.abort();
  await newer;
  await Promise.all([first!.finish(false), run!.finish(false)]);
  await f.pool.shutdown();
});

it("wakes a waiting run immediately when a worker slot or local reservation frees", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 1;
  const [first, second] = await Promise.all([f.place(), f.place()]);
  let placed: PlacedRun | undefined;
  const waiting = f.place().then((run) => {
    placed = run;
    return run;
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(placed).toBeUndefined();
  await second!.finish(false);
  // Advance strictly less than the 250ms poll interval to prove event-driven wakeup.
  await vi.advanceTimersByTimeAsync(10);
  expect(placed).toBeDefined();
  await Promise.all([first!.finish(false), (await waiting)!.finish(false)]);

  // Also wake immediately when local memory is released while waiting for headroom.
  const extra = createId("run");
  f.pool.memory.reserveLocal(extra, "other");
  f.status.ready = 0;
  f.status.poolStarting = 1;
  f.available.mockReturnValue(computerReserve + allowance);
  let localSettled = false;
  const localWait = f.pool.place({ ...f.input, warm: true }).then((run) => {
    localSettled = true;
    return run;
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(localSettled).toBe(false);
  f.pool.memory.finished(extra, "other", undefined, false);
  await vi.advanceTimersByTimeAsync(10);
  expect(localSettled).toBe(true);
  expect(await localWait).toBeUndefined();
  await f.pool.shutdown();
});

it("packs onto an earlier held worker before a fresh peer while probing workers concurrently", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 2;
  f.status.worker.vcpus = 4; // 3 slots per worker
  const createdIds: string[] = [];
  vi.mocked(f.client.create).mockImplementation(async (id) => {
    createdIds.push(id);
    return f.machine(id);
  });
  const thirdRunProbe = Promise.withResolvers<number>();
  let worker0Calls = 0;
  const worker0Probe = () => {
    worker0Calls += 1;
    // Calls 1 & 2 happen during run 2 (before and after worker 1 attaches): report full so run 2 uses worker 1.
    if (worker0Calls <= 2) return Promise.resolve(0);
    return thirdRunProbe.promise;
  };
  const worker1Probe = vi.fn(async () => 4096 * MiB);
  let sshIndex = 0;
  f.ssh.mockImplementation(async () => {
    const probe = sshIndex++ === 0 ? worker0Probe : worker1Probe;
    return {
      start: (input: sshLaunch.WorkerStart) => f.start(input),
      memoryBytes: probe,
      idle: f.idle,
      close: async () => {},
    };
  });

  // Run 1 attaches worker 0; run 2 sees worker 0 full and opens worker 1.
  const run1 = await f.place();
  const run2 = await f.place();
  expect(createdIds).toHaveLength(2);
  // Start run 3: worker 0's probe is pending while worker 1 responds immediately.
  // Packing must wait for worker 0 and choose worker 0 once it reports headroom.
  let run3: PlacedRun | undefined;
  const placing3 = f.place().then((run) => {
    run3 = run;
    return run;
  });
  await vi.advanceTimersByTimeAsync(10);
  expect(worker1Probe).toHaveBeenCalledTimes(1); // Probed concurrently with worker 0.
  expect(run3).toBeUndefined();
  thirdRunProbe.resolve(4096 * MiB);
  await placing3;
  const placementLogs = f.log.mock.calls
    .filter(([event]) => event === "run.placement")
    .map(([, fields]) => fields);
  expect(placementLogs.at(-1)?.workerId).toBe(createdIds[0]);
  await Promise.all([run1!.finish(false), run2!.finish(false), run3!.finish(false)]);
  await f.pool.shutdown();
});

it("bounds stalled worker probing to one probe timeout when peers are probed concurrently", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 2;
  f.status.worker.vcpus = 4; // 3 slots per worker
  let worker1Probes = 0;
  const probes: Array<() => Promise<number>> = [
    () => new Promise(() => {}),
    () =>
      new Promise((resolve) => {
        worker1Probes += 1;
        setTimeout(() => resolve(4096 * MiB), 1000);
      }),
  ];
  let index = 0;
  f.ssh.mockImplementation(async () => {
    const probe = probes[index++] ?? (async () => 4096 * MiB);
    return {
      start: (input: sshLaunch.WorkerStart) => f.start(input),
      memoryBytes: probe,
      idle: f.idle,
      close: async () => {},
    };
  });
  const first = await f.place();
  const secondPromise = f.place();
  // Probe 1 times out at 1500ms -> worker 1 attaches -> probe 2 on worker 0 times out at 1500ms -> places on worker 1.
  await vi.advanceTimersByTimeAsync(3002);
  const second = await secondPromise;
  expect(f.client.create).toHaveBeenCalledTimes(2);
  // Worker 0 stalls for 1500ms while worker 1 takes 1000ms. Concurrent probing
  // completes in 1500ms total instead of 2500ms sequentially.
  let placed: PlacedRun | undefined;
  const thirdPromise = f.place().then((run) => {
    placed = run;
    return run;
  });
  await vi.advanceTimersByTimeAsync(1499);
  expect(worker1Probes).toBe(1);
  expect(placed).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2);
  expect(placed).toBeDefined();
  await Promise.all([
    first!.finish(false),
    second!.finish(false),
    (await thirdPromise)!.finish(false),
  ]);
  await f.pool.shutdown();
});

it("records an order failure that lands during #room without ordering a replacement", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 2;
  // Worker 0 is held (1/2 slots) and its second probe hangs while an ordered worker 1 rejects.
  const first = await f.place();
  const gateProbe = Promise.withResolvers<number>();
  f.memoryBytes
    .mockResolvedValueOnce(0) // Forces ordering worker 1.
    .mockReturnValueOnce(gateProbe.promise); // Keeps waiting request inside #room during order rejection.
  const createGate = Promise.withResolvers<Worker>();
  vi.mocked(f.client.create).mockImplementationOnce(() => createGate.promise);

  const stop = new AbortController();
  const second = f.pool.place({ ...f.input, signal: stop.signal });
  await vi.advanceTimersByTimeAsync(1);
  expect(f.client.create).toHaveBeenCalledTimes(2);
  // Advance past the 250ms tick so the waiter re-enters #room on worker 0 while worker 1 is still booting.
  await vi.advanceTimersByTimeAsync(250);
  // Reject worker 1 while the waiter is inside #room, then let #room report worker 0 still full.
  createGate.reject(new Error("boom"));
  await vi.advanceTimersByTimeAsync(1);
  gateProbe.resolve(0);
  await vi.advanceTimersByTimeAsync(500);
  // Must NOT order a third worker after the failure landed during #room.
  expect(f.client.create).toHaveBeenCalledTimes(2);
  stop.abort();
  expect(await second).toBeUndefined();
  await first!.finish(false);
  await f.pool.shutdown();
});

it("aborts cleanly when signal fires while probing multiple held workers", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 2;
  f.status.worker.vcpus = 4;
  f.memoryBytes.mockResolvedValueOnce(0);
  const first = await f.place();
  const second = await f.place();
  expect(f.client.create).toHaveBeenCalledTimes(2);
  f.memoryBytes.mockReturnValue(new Promise(() => {}));
  const stop = new AbortController();
  const placing = f.pool.place({ ...f.input, signal: stop.signal });
  await vi.advanceTimersByTimeAsync(1);
  stop.abort();
  expect(await placing).toBeUndefined();
  await Promise.all([first!.finish(false), second!.finish(false)]);
  await f.pool.shutdown();
});

it("preserves an order failure across queue handoff when the opener aborts before the failure lands", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.limit = f.status.ready = 2;
  const first = await f.place();
  const successorProbe = Promise.withResolvers<number>();
  f.memoryBytes
    .mockResolvedValueOnce(0) // Opener sees worker 0 full and orders worker 1.
    .mockReturnValueOnce(successorProbe.promise); // Successor stalls in #room on worker 0.
  const createGate = Promise.withResolvers<Worker>();
  vi.mocked(f.client.create).mockImplementationOnce(() => createGate.promise);

  const openerStop = new AbortController();
  const opener = f.pool.place({ ...f.input, signal: openerStop.signal });
  await vi.advanceTimersByTimeAsync(1);
  expect(f.client.create).toHaveBeenCalledTimes(2);

  const successorStop = new AbortController();
  const successor = f.pool.place({ ...f.input, signal: successorStop.signal });
  await vi.advanceTimersByTimeAsync(1);
  // Abort the opener so the successor takes over while worker 1 is still creating.
  openerStop.abort();
  expect(await opener).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);

  // Reject worker 1 while the successor is probing worker 0, then report worker 0 full.
  createGate.reject(new PccRefusal("worker-limit", false));
  await vi.advanceTimersByTimeAsync(1);
  successorProbe.resolve(0);
  await vi.advanceTimersByTimeAsync(500);
  // Successor must see the failed order and not issue a third create().
  expect(f.client.create).toHaveBeenCalledTimes(2);

  successorStop.abort();
  expect(await successor).toBeUndefined();
  await first!.finish(false);
  await f.pool.shutdown();
});

it("preserves an order failure across queue handoff while the successor's workerLaunch() is pending", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.status.ready = 1;
  f.status.limit = 2;
  const createGate = Promise.withResolvers<Worker>();
  vi.mocked(f.client.create).mockImplementationOnce(() => createGate.promise);

  const successorLaunch = Promise.withResolvers<HarnessWorkerLaunch | undefined>();
  const defaultLaunch = f.workerLaunch.getMockImplementation()!;
  f.workerLaunch
    .mockImplementationOnce(defaultLaunch)
    .mockImplementationOnce(() => successorLaunch.promise);

  const openerStop = new AbortController();
  const opener = f.pool.place({ ...f.input, signal: openerStop.signal });
  await vi.advanceTimersByTimeAsync(1);
  expect(f.client.create).toHaveBeenCalledTimes(1);

  const successor = f.pool.place({ ...f.input, runId: createId("run") });
  await vi.advanceTimersByTimeAsync(1);

  // Abort the opener so the successor is promoted and pauses inside workerLaunch().
  openerStop.abort();
  expect(await opener).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.workerLaunch).toHaveBeenCalledTimes(2);

  // Reject the shared order while the successor's workerLaunch() is still pending.
  createGate.reject(new PccRefusal("worker-limit", false));
  await vi.advanceTimersByTimeAsync(1);

  // Now finish workerLaunch() and advance past status refresh + capacity wait.
  successorLaunch.resolve(await defaultLaunch());
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.client.create).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(capacityWaitMs);
  expect(await successor).toBeUndefined();
  expect(f.client.create).toHaveBeenCalledTimes(1);
  expect(f.log).toHaveBeenCalledWith(
    "run.placement",
    expect.objectContaining({ outcome: "fallback", reason: "worker-limit" }),
  );
  await f.pool.shutdown();
});

it("shares one PCC socket check per interval across many unresolved releases and stops on resolution or shutdown", async () => {
  vi.useFakeTimers();
  await onLinux(async ({ socket, local }) => {
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const runIds = ids.map(() => createId("run"));
    await mkdir(local, { recursive: true });
    for (let i = 0; i < ids.length; i++) {
      await writeFile(join(local, [ids[i], runIds[i], 1, createId("thread")].join(".")), "");
    }
    const pool = WorkerPlacement.onComputer("runner")!;
    const canPlace = vi.spyOn(pool, "canPlace", "get");
    const list = vi.spyOn(PccClient.prototype, "list").mockResolvedValue([]);
    const release = vi
      .spyOn(PccClient.prototype, "release")
      .mockImplementation(async (id) =>
        id === ids[0] ? { state: "released", accessClosed: true } : { state: "released" },
      );
    const proofs = new Map<string, Promise<void>>();
    try {
      await pool.sweep((attempt, proof) => {
        proofs.set(attempt.runId, proof);
      });
      // Five pending retries (four markers + deferred listing) share one check per 2 s tick.
      canPlace.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(canPlace).toHaveBeenCalledTimes(5);
      expect(release).not.toHaveBeenCalled();

      // Socket returns: all four releases + list attempt once; ids[0] resolves and removes its marker,
      // while the remaining three keep their independent backoffs.
      await writeFile(socket, "");
      canPlace.mockClear();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(canPlace).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(4);
      await proofs.get(runIds[0]!);
      expect(await readdir(local)).toHaveLength(3);

      // Next 2 s tick retries only the three still-unproven releases with one shared socket check.
      release.mockResolvedValue({ state: "released", accessClosed: true });
      canPlace.mockClear();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(canPlace).toHaveBeenCalledTimes(1);
      await Promise.all(proofs.values());
      expect(await readdir(local)).toEqual([]);

      // Once all releases and listing resolve, zero further socket checks run.
      canPlace.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(canPlace).not.toHaveBeenCalled();
    } finally {
      await pool.shutdown();
    }
  });
});

it("does not stall unproven release recovery when the wall clock jumps backwards", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const run = await f.place();
  f.close.mockResolvedValueOnce({ empty: false, oom: false });
  const release = vi.mocked(f.client.release).mockResolvedValue({ state: "released" });
  const { unproven } = await run!.finish(false);
  expect(release).toHaveBeenCalledTimes(1);

  // Set the wall clock back one hour; monotonic backoff must still retry after 2 s.
  vi.setSystemTime(Date.now() - 60 * 60_000);
  release.mockResolvedValueOnce({ state: "released", accessClosed: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(release).toHaveBeenCalledTimes(2);
  await unproven;
  await f.pool.shutdown();
});
