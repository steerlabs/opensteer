import { existsSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  WorkerEngine,
  WorkerEngineExamination,
  WorkerEngineFinding,
} from "@opensteer/harness";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EngineChecks } from "./engine-checks.js";
import { PccClient } from "./pcc-client.js";
import { WorkerPlacement } from "./worker-placement.js";

const minute = 60_000;
const GiB = 1024 ** 3;
const passed: WorkerEngineFinding = { outcome: "passed" };

let root: string;
const running: EngineChecks[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "engine-checks-"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(running.splice(0).map((checks) => checks.shutdown()));
  await rm(root, { recursive: true, force: true });
});

/** An installed engine, and what its examination does. */
async function installed(name = "engine") {
  const executable = join(root, name);
  await writeFile(executable, "engine");
  const engine = {
    name,
    executable,
    revision: 1,
    version: vi.fn(async (): Promise<string | undefined> => "1.0.0"),
    examine: vi.fn(
      async (_examination: WorkerEngineExamination): Promise<WorkerEngineFinding> => passed,
    ),
  };
  return engine satisfies WorkerEngine;
}

/** One start of the Runner. Its folder is kept from one to the next. */
function runner(
  engines: WorkerEngine[],
  options: { available?: () => number | undefined; probingInstallations?: () => boolean } = {},
) {
  const log = vi.fn((_event: string, _fields: Record<string, unknown>) => undefined);
  const placement = new WorkerPlacement(
    new PccClient("test"),
    options.available ?? (() => 8 * GiB),
  );
  const reserve = vi.spyOn(placement, "reserveCheck");
  const containment = {
    groupDirectory: vi.fn((_id: string) => undefined),
    terminate: vi.fn(async (_id: string) => "proven" as const),
    wrap: vi.fn((_id: string, inner: (launch: never) => never) => inner),
  };
  const directory = join(root, "private", "engine-checks");
  const usable = vi.fn(async (): Promise<readonly WorkerEngine[] | undefined> => engines);
  const checks = new EngineChecks({
    directory,
    containment: containment as never,
    workers: placement,
    engines: usable,
    ...(options.probingInstallations ? { probingInstallations: options.probingInstallations } : {}),
    log,
  });
  running.push(checks);
  return {
    checks,
    containment,
    directory,
    placement,
    reserve,
    usable,
    /** What was logged, in order. */
    logged: () => log.mock.calls.map(([, fields]) => fields),
  };
}

/** Lets a scheduled look and the check it starts finish. */
async function pass(checks: EngineChecks, ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await checks.lookAhead();
}

it("checks each engine ahead of need, once, and remembers a pass across restarts", async () => {
  const [one, two] = [await installed("one"), await installed("two")];
  let busy = 0;
  for (const engine of [one, two])
    engine.examine.mockImplementation(async ({ directory }) => {
      expect(++busy).toBe(1);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      await Promise.resolve();
      busy -= 1;
      return passed;
    });
  const first = runner([one, two]);
  // A run before that waits for nothing: it stays on the computer.
  expect(await Promise.all([first.checks.placeable(one), first.checks.placeable(one)])).toEqual([
    false,
    false,
  ]);
  await first.checks.lookAhead();
  expect(await first.checks.placeable(one)).toBe(true);
  expect(await first.checks.placeable(two)).toBe(true);
  expect(first.logged()).toMatchObject([
    { engine: "one", version: "1.0.0", outcome: "passed" },
    { engine: "two", version: "1.0.0", outcome: "passed" },
  ]);
  expect(readdirSync(first.directory)).toEqual(["verdicts.json"]);
  expect((await stat(join(first.directory, "verdicts.json"))).mode & 0o777).toBe(0o600);

  const second = runner([one, two]);
  expect(await second.checks.placeable(one)).toBe(true);
  await second.checks.lookAhead();
  expect(one.examine).toHaveBeenCalledOnce();
  expect(two.examine).toHaveBeenCalledOnce();
  expect(second.logged()).toEqual([]);
});

it("leaves room for startup probes and checks a new copy after the old one finishes", async () => {
  const engine = await installed();
  let probing = true;
  const { checks, usable } = runner([engine], { probingInstallations: () => probing });
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(false);
  expect(usable).not.toHaveBeenCalled();
  expect(engine.examine).not.toHaveBeenCalled();

  probing = false;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<WorkerEngineFinding>();
  engine.examine.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  // The previously deferred check must wake up without another catalog request.
  await vi.advanceTimersByTimeAsync(minute);
  await started.promise;
  try {
    await appendFile(engine.executable, "update");
    expect(await checks.placeable(engine)).toBe(false);
    expect(engine.examine).toHaveBeenCalledOnce();
  } finally {
    finish.resolve(passed);
  }
  await vi.waitFor(() => expect(engine.examine).toHaveBeenCalledTimes(2));
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(true);
});

it("checks again after the file, what it starts or the check itself changed", async () => {
  const engine = await installed();
  const { checks, logged } = runner([engine]);
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(true);
  const changed = async () => {
    expect(await checks.placeable(engine)).toBe(false);
    await checks.lookAhead();
    expect(await checks.placeable(engine)).toBe(true);
  };
  // A wrapper script stays as it is while the engine it starts is updated.
  engine.version.mockResolvedValue("1.1.0");
  await changed();
  await appendFile(engine.executable, "!");
  await changed();
  engine.revision = 2;
  await changed();
  expect(engine.examine).toHaveBeenCalledTimes(4);
  // Replaced between two looks, with nobody telling the Runner.
  engine.version.mockResolvedValue("1.2.0");
  await vi.advanceTimersByTimeAsync(15 * minute);
  await checks.lookAhead();
  expect(engine.examine).toHaveBeenCalledTimes(5);
  // Gone: nothing is placed, and nothing is decided about it.
  await rm(engine.executable);
  expect(await checks.placeable(engine)).toBe(false);
  expect(engine.examine).toHaveBeenCalledTimes(5);
  expect(logged().at(-1)).toMatchObject({
    outcome: "unfinished",
    reason: expect.stringContaining("ENOENT"),
  });
});

it("tries a check that could not be finished again after 2, 10 and 30 minutes, saying why once", async () => {
  const engine = await installed();
  engine.examine.mockImplementation(async ({ notes }) => {
    notes.stage = "making its model request";
    notes.otherHosts.add("statistics.example");
    throw new Error("it ended with SIGKILL");
  });
  const { checks, logged, directory } = runner([engine]);
  await checks.lookAhead();
  let tries = 1;
  for (const wait of [2, 10, 30, 30]) {
    await pass(checks, wait * minute - 1_000);
    expect(await checks.placeable(engine)).toBe(false);
    expect(engine.examine).toHaveBeenCalledTimes(tries);
    await pass(checks, 1_000);
    expect(engine.examine).toHaveBeenCalledTimes(++tries);
  }
  expect(logged()).toMatchObject([
    {
      outcome: "unfinished",
      reason: "it ended with SIGKILL",
      stage: "making its model request",
      otherHosts: ["statistics.example"],
      retryInMinutes: 2,
    },
  ]);
  // Nothing of it is kept: the next Runner starts afresh.
  expect(existsSync(join(directory, "verdicts.json"))).toBe(false);
  engine.examine.mockResolvedValue(passed);
  await pass(checks, 30 * minute);
  expect(await checks.placeable(engine)).toBe(true);
});

it("retries by itself, without a run or a restart", async () => {
  const engine = await installed();
  engine.examine.mockRejectedValueOnce(new Error("ENOSPC: no space left on device"));
  const { checks } = runner([engine]);
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(false);
  await vi.advanceTimersByTimeAsync(2 * minute);
  await vi.waitFor(async () => expect(await checks.placeable(engine)).toBe(true));
  expect(engine.examine).toHaveBeenCalledTimes(2);
});

it("counts its folder not being writable as unfinished", async () => {
  const engine = await installed();
  await writeFile(join(root, "private"), "a file where the folder should be");
  const { checks, logged } = runner([engine]);
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(false);
  expect(logged()).toMatchObject([
    { outcome: "unfinished", reason: expect.stringMatching(/ENOTDIR|EEXIST/u) },
  ]);
});

it("keeps a refused engine on the computer across restarts and looks at it again a day later", async () => {
  const engine = await installed();
  engine.examine.mockImplementation(async ({ notes }) => {
    notes.otherHosts.add("api.example");
    return { outcome: "refused", reason: "it did not keep to the relay it was given" };
  });
  const first = runner([engine]);
  await first.checks.lookAhead();
  expect(first.logged()).toMatchObject([
    {
      outcome: "refused",
      reason: "it did not keep to the relay it was given",
      otherHosts: ["api.example"],
    },
  ]);
  const { checks } = runner([engine]);
  await pass(checks, 23 * 60 * minute);
  expect(await checks.placeable(engine)).toBe(false);
  expect(engine.examine).toHaveBeenCalledOnce();
  engine.examine.mockResolvedValue(passed);
  await pass(checks, 60 * minute);
  expect(await checks.placeable(engine)).toBe(true);
});

it("is not held up by a clock that was set back", async () => {
  const engine = await installed();
  engine.examine.mockResolvedValueOnce({ outcome: "refused", reason: "no" });
  const { checks } = runner([engine]);
  await checks.lookAhead();
  vi.setSystemTime(Date.now() - 365 * 24 * 60 * minute);
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(true);
});

it("starts no check without the memory for it, and counts the engine's like a run's", async () => {
  const engine = await installed();
  let available = 1 * GiB;
  const { checks, logged, placement, reserve } = runner([engine], { available: () => available });
  await checks.lookAhead();
  await pass(checks, 2 * minute);
  expect(engine.examine).not.toHaveBeenCalled();
  expect(logged()).toMatchObject([
    { outcome: "waiting", reason: expect.stringContaining("too little free memory") },
  ]);
  // While it runs, nothing else is given the same memory.
  available = 1.5 * GiB;
  engine.examine.mockImplementation(async () => {
    expect(placement.reserveCheck(0.5 * GiB)).toBeUndefined();
    return passed;
  });
  await pass(checks, 2 * minute);
  expect(await checks.placeable(engine)).toBe(true);
  expect(reserve).toHaveBeenCalledWith(0.5 * GiB);
  expect(placement.reserveCheck(0.5 * GiB)).toBeDefined();
});

it("ends everything a check started before it frees its memory and removes its folder", async () => {
  const engine = await installed();
  const { checks, containment, directory, placement } = runner([engine], {
    available: () => 1.5 * GiB,
  });
  let during = "";
  engine.examine.mockImplementation(async (examination) => {
    during = examination.directory;
    return passed;
  });
  containment.terminate.mockImplementation(async (id) => {
    expect(id).toBe(containment.wrap.mock.calls[0]![0]);
    expect(existsSync(during)).toBe(true);
    expect(placement.reserveCheck(0.5 * GiB)).toBeUndefined();
    return "proven";
  });
  await checks.lookAhead();
  expect(containment.terminate).toHaveBeenCalledOnce();
  expect(during.startsWith(directory)).toBe(true);
  expect(existsSync(during)).toBe(false);
});

it("gives a check half a minute, and one that ignores being stopped a little more", async () => {
  const engine = await installed();
  const { checks, containment, logged } = runner([engine]);
  engine.examine.mockImplementation(({ signal }) => {
    const ended = Promise.withResolvers<never>();
    signal.addEventListener("abort", () => ended.reject(new Error("aborted")));
    return ended.promise;
  });
  const first = checks.lookAhead();
  await vi.waitFor(() => expect(engine.examine).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(30_000);
  await first;
  expect(logged()).toMatchObject([
    { outcome: "unfinished", reason: "it took longer than 30 seconds" },
  ]);
  engine.examine.mockImplementation(() => new Promise(() => undefined));
  await vi.advanceTimersByTimeAsync(2 * minute);
  await vi.waitFor(() => expect(engine.examine).toHaveBeenCalledTimes(2));
  expect(containment.terminate).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(35_000);
  await vi.waitFor(() => expect(containment.terminate).toHaveBeenCalledTimes(2));
});

it("stops a running check with the Runner, leaving nothing behind and nothing decided", async () => {
  const engine = await installed();
  const { checks, containment, directory, logged } = runner([engine]);
  let signal: AbortSignal | undefined;
  engine.examine.mockImplementation((examination) => {
    signal = examination.signal;
    const ended = Promise.withResolvers<never>();
    signal.addEventListener("abort", () => ended.reject(new Error("aborted")));
    return ended.promise;
  });
  void checks.lookAhead();
  await vi.waitFor(() => expect(engine.examine).toHaveBeenCalledOnce());
  await checks.shutdown();
  expect(signal!.aborted).toBe(true);
  expect(containment.terminate).toHaveBeenCalledOnce();
  expect(readdirSync(directory)).toEqual([]);
  expect(logged()).toEqual([]);
  // Nothing starts any more, and no timer is left.
  expect(await checks.placeable(engine)).toBe(false);
  await checks.lookAhead();
  expect(engine.examine).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("removes what a killed Runner's check left, and starts over from an unreadable record", async () => {
  const engine = await installed();
  const directory = join(root, "private", "engine-checks");
  await mkdir(join(directory, "check-left", "engine"), { recursive: true });
  await writeFile(join(directory, "verdicts.json"), '{"engine:/x":{"outcome":"pas');
  const { checks } = runner([engine]);
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(true);
  await vi.waitFor(() => expect(readdirSync(directory)).toEqual(["verdicts.json"]));
});

it("isolates a sign-in refusal by account and copy until reauthentication or thirty minutes", async () => {
  const engine = await installed();
  const { checks, logged } = runner([engine]);
  await checks.lookAhead();
  const a = checks.forAccount("one");
  const b = checks.forAccount("two");
  expect(await a.placeable(engine)).toBe(true);
  a.distrust(engine);
  a.distrust(engine);
  expect(await a.placeable(engine)).toBe(false);
  expect(await b.placeable(engine)).toBe(true);
  expect(logged().slice(1)).toMatchObject([
    { outcome: "distrusted", reason: "Worker sign-in refused" },
  ]);
  await checks.shutdown();
  const later = runner([engine]).checks;
  expect(await later.forAccount("one").placeable(engine)).toBe(false);
  later.signedIn("two");
  expect(await later.forAccount("one").placeable(engine)).toBe(false);
  later.signedIn("one");
  expect(await later.forAccount("one").placeable(engine)).toBe(true);
  later.forAccount("one").distrust(engine);
  await pass(later, 30 * minute - 1);
  expect(await later.forAccount("one").placeable(engine)).toBe(false);
  await pass(later, 1);
  expect(await later.forAccount("one").placeable(engine)).toBe(true);
  // A renewal that was only slow keeps the account away for as long as it says.
  later.forAccount("one").distrust(engine, minute);
  await pass(later, minute - 1);
  expect(await later.forAccount("one").placeable(engine)).toBe(false);
  await pass(later, 1);
  expect(await later.forAccount("one").placeable(engine)).toBe(true);
  expect(engine.examine).toHaveBeenCalledOnce();
});

it("does not hold a failed run of the old copy against an updated one", async () => {
  const engine = await installed();
  const { checks } = runner([engine]);
  await checks.lookAhead();
  // The run was placed with this object; an update is found through another.
  expect(await checks.placeable(engine)).toBe(true);
  const updated = { ...engine, version: vi.fn(async () => "2.0.0") };
  expect(await checks.placeable(updated)).toBe(false);
  await vi.waitFor(async () => expect(await checks.placeable(updated)).toBe(true));
  checks.forAccount("one").distrust(engine);
  expect(await checks.forAccount("one").placeable(updated)).toBe(true);
});

it("checks nothing while nothing can be placed, and looks again soon, then every minute", async () => {
  const engine = await installed();
  const { checks, usable } = runner([engine]);
  usable.mockResolvedValue(undefined);
  await checks.lookAhead();
  for (const wait of [5, 10, 20, 40, 60, 60]) {
    usable.mockClear();
    await vi.advanceTimersByTimeAsync(wait * 1_000 - 1);
    expect(usable).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(usable).toHaveBeenCalledOnce();
  }
  expect(engine.examine).not.toHaveBeenCalled();
  usable.mockResolvedValue([engine]);
  await vi.advanceTimersByTimeAsync(minute);
  await vi.waitFor(() => expect(engine.examine).toHaveBeenCalledOnce());
});

it("keeps the last pass on disk and in memory through missing versions and unfinished updates", async () => {
  const engine = await installed();
  const { checks, directory } = runner([engine]);
  await checks.lookAhead();
  const saved = () => readFileSync(join(directory, "verdicts.json"), "utf8");
  const pass = saved();
  engine.version
    .mockResolvedValueOnce("  ")
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("offline"));
  for (let i = 0; i < 3; i++) expect(await checks.placeable(engine)).toBe(false);
  expect(engine.examine).toHaveBeenCalledOnce();
  engine.version.mockResolvedValue("2");
  engine.examine.mockRejectedValueOnce(new Error("busy"));
  await checks.lookAhead();
  expect(await checks.placeable(engine)).toBe(false);
  expect(saved()).toBe(pass);
  engine.version.mockResolvedValue("1.0.0");
  expect(await checks.placeable(engine)).toBe(true);
  expect(await runner([engine]).checks.placeable(engine)).toBe(true);
  expect(engine.examine).toHaveBeenCalledTimes(2);
});
