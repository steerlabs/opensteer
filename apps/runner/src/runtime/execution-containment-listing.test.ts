import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ExecutionContainment, listLinuxProcesses } from "./execution-containment.js";

const stuck = vi.hoisted(() => ({ ready: undefined as Promise<number> | undefined }));

/** Stands in for a `ps` or `lsof` that says nothing, and takes a while to go when it is ended. */
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const run = promisify(actual.execFile);
  return {
    ...actual,
    execFile: Object.assign(vi.fn(actual.execFile), {
      [promisify.custom]: (_file: string, _args: readonly string[], options: object) => {
        const running = run(
          process.execPath,
          [
            "-e",
            "process.on('SIGTERM', () => setTimeout(process.exit, 1_000)); setInterval(() => {}, 1_000); console.error('ready')",
          ],
          options,
        );
        stuck.ready = new Promise((resolve) =>
          running.child.stderr!.once("data", () => resolve(running.child.pid!)),
        );
        return running;
      },
    }),
  };
});

function runs(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Expects the stand-in to run still, and to go now that it was given up. */
async function expectGivenUp(pid: number) {
  expect(runs(pid)).toBe(true);
  vi.useRealTimers();
  await expect.poll(() => runs(pid), { timeout: 3_000 }).toBe(false);
}

async function startedStandIn(): Promise<number> {
  await vi.waitFor(() => expect(stuck.ready).toBeDefined());
  const pid = await stuck.ready!;
  stuck.ready = undefined;
  onTestFinished(() => {
    if (runs(pid)) process.kill(pid, "SIGKILL");
  });
  return pid;
}

const never = () => new Promise<never>(() => undefined);

/** What each look comes to once more time than any of them may take has passed. */
async function inTime<T>(look: Promise<T>): Promise<T> {
  const settled = look.then(
    (value) => () => value,
    (error: unknown) => () => {
      throw error;
    },
  );
  await vi.advanceTimersByTimeAsync(120_000);
  return (await settled)();
}

function useFakeTimers() {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
}

it("waits 20 seconds for the processes, and then says that it does not know", async () => {
  useFakeTimers();
  let told: AbortSignal | undefined;
  const containment = new ExecutionContainment({
    bootId: "rbt_a",
    dataDirectory: "/data",
    listProcesses: (_variable, signal) => {
      told = signal;
      return never();
    },
  });
  const looked = vi.fn();
  void containment.liveRoots("run").then(looked);
  await vi.advanceTimersByTimeAsync(19_999);
  expect(looked).not.toHaveBeenCalled();
  expect(told?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(looked).toHaveBeenCalledWith("unverifiable");
  expect(told?.aborted).toBe(true);
});

it("never takes a missing answer for nothing left, and stops the engine all the same", async () => {
  useFakeTimers();
  const containment = new ExecutionContainment({
    bootId: "rbt_a",
    dataDirectory: "/data",
    listProcesses: never,
    platform: "darwin",
  });
  expect(await inTime(containment.liveProcessRoots("run"))).toBe("unverifiable");
  await expect(inTime(containment.listeningPort("run"))).rejects.toThrow("Could not check");
  const stopEngine = vi.fn(async () => undefined);
  expect(await inTime(containment.terminate("run", stopEngine))).toBe("unverifiable");
  expect(stopEngine).toHaveBeenCalledOnce();
  expect(await inTime(containment.reapBoot())).toBe("unverifiable");
  expect(await inTime(containment.reapEarlierBoots())).toBe("unverifiable");
  expect(await inTime(containment.shutdownProof())).toMatchObject({ termination: "unverifiable" });
});

it("still finds and ends what runs once the processes are listed again", async () => {
  useFakeTimers();
  let looks = 0;
  let alive = true;
  const containment: ExecutionContainment = new ExecutionContainment({
    bootId: "rbt_a",
    dataDirectory: "/data",
    listProcesses: async () => {
      looks += 1;
      if (looks === 1) return never();
      return alive
        ? [
            {
              identity: "left-over",
              pid: 4_242,
              ppid: 1,
              scope: containment.scope("run"),
              signal: () => void (alive = false),
            },
          ]
        : [];
    },
  });
  expect(await inTime(containment.terminate("run", async () => undefined))).toBe("proven");
  expect(alive).toBe(false);
});

describe.skipIf(process.platform === "win32")("on a Mac", () => {
  it("ends a ps that does not answer, and does not wait for it to exit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      platform: "darwin",
    });
    const looked = containment.liveRoots("run");
    const pid = await startedStandIn();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await looked).toBe("unverifiable");
    await expectGivenUp(pid);
  });

  it("ends an lsof that does not answer, and does not wait for it to exit", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const late = new AbortController();
    const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(late.signal);
    onTestFinished(() => {
      platform.mockRestore();
      limit.mockRestore();
    });
    const containment: ExecutionContainment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      listProcesses: async () => [
        { identity: "server", pid: 4_242, ppid: 1, scope: containment.scope("run") },
      ],
    });
    const looked = containment.listeningPort("run").catch((error: unknown) => error);
    const pid = await startedStandIn();
    expect(limit).toHaveBeenCalledWith(2_000);
    late.abort();
    expect(await looked).toMatchObject({ name: "AbortError" });
    await expectGivenUp(pid);
  });
});

it("ends a Linux scan nobody waits for any more, so the next one never runs beside it", async () => {
  const procRoot = await mkdtemp(join(tmpdir(), "proc-"));
  onTestFinished(() => rm(procRoot, { force: true, recursive: true }));
  for (const pid of ["7001", "7002", "7003"]) await mkdir(join(procRoot, pid));
  // Every look at the clock finds a slice over, so the scan yields before each process.
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 1_000));
  onTestFinished(() => clock.mockRestore());
  const late = new AbortController();
  const scan = listLinuxProcesses("OPENSTEER_TEST", procRoot, late.signal);
  late.abort();
  const looks = clock.mock.calls.length;
  await expect(scan).resolves.toMatchObject({ incomplete: true, processes: [] });
  // It stopped where it yielded, before the first process.
  expect(clock.mock.calls.length).toBe(looks);
});
