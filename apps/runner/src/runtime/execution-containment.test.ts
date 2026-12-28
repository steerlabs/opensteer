import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engineQuestion, spawnSupervised } from "@opensteer/harness";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  ExecutionContainment,
  executionScopeVariable,
  linuxPlaces,
} from "./execution-containment.js";
import { LinuxExecutionCgroups, type ExecutionCgroupFs } from "./execution-cgroup.js";

/**
 * Real process trees, each shaped like a way an engine's processes outlive the
 * engine: a leader that exits and leaves a child, a descendant that detaches
 * into its own session, and a process that ignores SIGTERM.
 */
const platformVerifies = process.platform === "darwin" || process.platform === "linux";
const directories: string[] = [];
const spawned: number[] = [];

afterEach(async () => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

async function dataDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "opensteer-containment-"));
  directories.push(path);
  return path;
}

/**
 * Starts `script` in Node through the containment wrapper and returns the pids
 * it reports on stdout, one per line, once it has reported `expected` of them.
 */
async function launch(
  containment: ExecutionContainment,
  executionId: string,
  script: string,
  expected: number,
): Promise<number[]> {
  const wrapped = containment.wrap(
    executionId,
    (input) => input,
  )({
    args: ["-e", script],
    cwd: tmpdir(),
    environment: { PATH: process.env.PATH ?? "" },
    executable: process.execPath,
  });
  const child = spawn(wrapped.executable, [...wrapped.args], {
    cwd: wrapped.cwd,
    detached: true,
    env: { ...wrapped.environment },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pids: number[] = [];
  let buffered = "";
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) pids.push(Number(line));
      if (pids.length >= expected) resolve();
    });
  });
  spawned.push(...pids);
  return pids;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleeper = `setInterval(() => {}, 1000)`;
/** Prints its own pid and that of a child it starts in `options`, then optionally exits. */
const parentOf = (childOptions: string, exitAfter: boolean) => `
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(sleeper)}], { stdio: "ignore", ${childOptions} });
  child.unref();
  process.stdout.write(process.pid + "\\n" + child.pid + "\\n", () => { ${exitAfter ? "process.exit(0)" : ""} });
  setInterval(() => {}, 1000);
`;

describe.runIf(platformVerifies)("ExecutionContainment", () => {
  it("finds a listening task server and reaps it after a Runner restart", async () => {
    const directory = await dataDirectory();
    const prior = new ExecutionContainment({ bootId: "rbt_prior", dataDirectory: directory });
    const [pid] = await launch(
      prior,
      "warm-1",
      `
      const server=require("node:net").createServer();
      server.listen(0,"127.0.0.1",()=>console.log(process.pid));
    `,
      1,
    );
    expect(await prior.listeningPort("warm-1")).toBeGreaterThan(0);
    expect(await prior.listeningPort("another")).toBeUndefined();
    const next = new ExecutionContainment({ bootId: "rbt_next", dataDirectory: directory });
    expect(await next.reapEarlierBoots()).toBe("proven");
    expect(alive(pid!)).toBe(false);
  });

  it("ends a child its leader left behind in the same process group", async () => {
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: await dataDirectory(),
    });
    const [leader, child] = await launch(containment, "run_1", parentOf("", true), 2);
    await expect.poll(() => alive(leader!), { timeout: 5_000 }).toBe(false);
    expect(alive(child!)).toBe(true);

    await expect(containment.terminate("run_1")).resolves.toBe("proven");
    expect(alive(child!)).toBe(false);
  });

  it("ends a descendant that detached into a session of its own", async () => {
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: await dataDirectory(),
    });
    const [leader, escaped] = await launch(
      containment,
      "run_1",
      parentOf("detached: true", false),
      2,
    );

    await expect(containment.terminate("run_1")).resolves.toBe("proven");
    expect(alive(leader!)).toBe(false);
    expect(alive(escaped!)).toBe(false);
  });

  it("kills a process that ignores SIGTERM", async () => {
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: await dataDirectory(),
      terminationGraceMs: 100,
    });
    const [stubborn] = await launch(
      containment,
      "run_1",
      `process.on("SIGTERM", () => {}); process.stdout.write(process.pid + "\\n"); ${sleeper}`,
      1,
    );

    await expect(containment.terminate("run_1")).resolves.toBe("proven");
    expect(alive(stubborn!)).toBe(false);
  });

  it("leaves other executions, boots and installations alone", async () => {
    const directory = await dataDirectory();
    const earlier = new ExecutionContainment({ bootId: "rbt_earlier", dataDirectory: directory });
    const current = new ExecutionContainment({ bootId: "rbt_current", dataDirectory: directory });
    const elsewhere = new ExecutionContainment({
      bootId: "rbt_earlier",
      dataDirectory: await dataDirectory(),
    });
    const [orphan] = await launch(earlier, "run_1", parentOf("", false), 2);
    const [sibling] = await launch(current, "run_2", parentOf("", false), 2);
    const [foreign] = await launch(elsewhere, "run_1", parentOf("", false), 2);

    await expect(current.terminate("run_1")).resolves.toBe("proven");
    expect(alive(orphan!)).toBe(true);
    expect(alive(sibling!)).toBe(true);

    await expect(current.reapEarlierBoots()).resolves.toBe("proven");
    expect(alive(orphan!)).toBe(false);
    expect(alive(sibling!)).toBe(true);
    expect(alive(foreign!)).toBe(true);
  });

  it.runIf(process.platform === "linux")(
    "A1(b): on Linux, supervised double-forked worker with cleared environment is re-parented to the subreaper, found, and ended",
    async () => {
      const containment = new ExecutionContainment({
        bootId: "rbt_subreaper",
        dataDirectory: await dataDirectory(),
        terminationGraceMs: 100,
      });
      const doubleForkScript = `
        const { spawn } = require("node:child_process");
        const middle = spawn(process.execPath, [
          "-e",
          \`
            const { spawn } = require("node:child_process");
            const worker = spawn(process.execPath, [
              "-e",
              'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'
            ], { detached: true, env: {}, stdio: "ignore" });
            worker.unref();
            process.stdout.write(String(worker.pid) + "\\\\n", () => process.exit(0));
          \`,
        ], { detached: true, env: {}, stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        middle.stdout.on("data", (chunk) => {
          out += chunk.toString("utf8");
          if (out.includes("\\n")) process.stdout.write(out);
        });
        setInterval(() => {}, 1000);
      `;
      const wrapped = containment.wrap(
        "run_subreaper",
        (input) => input,
      )({
        args: ["-e", doubleForkScript],
        cwd: tmpdir(),
        environment: { PATH: process.env.PATH ?? "" },
        executable: process.execPath,
      });
      const supervisedProc = spawnSupervised({ ...wrapped, output: "raw", stdin: "closed" });
      const [line] = await withTimeout(
        (async () => {
          for await (const chunk of supervisedProc.stdout)
            return chunk.toString("utf8").split("\n");
          return [];
        })(),
        5_000,
        { timeoutError: () => new Error("Double-forked worker never reported its PID") },
      );
      const workerPid = Number(line);
      expect(workerPid).toBeGreaterThan(0);
      spawned.push(workerPid);
      expect(alive(workerPid)).toBe(true);

      await expect(containment.terminate("run_subreaper")).resolves.toBe("proven");
      expect(alive(workerPid)).toBe(false);
    },
  );
});

describe("ExecutionContainment.liveRoots", () => {
  it("counts the execution's process trees: none, one launch, or one with a detached escapee", async () => {
    const listed: { identity: string; pid: number; ppid: number; scope: string | null }[] = [];
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      listProcesses: async () => listed,
    });
    const scope = containment.scope("run_1");
    // Another execution's tree and an unmarked process are not this one's.
    listed.push(
      { identity: "10@a", pid: 10, ppid: 1, scope: containment.scope("run_2") },
      { identity: "11@a", pid: 11, ppid: 1, scope: null },
    );
    await expect(containment.liveRoots("run_1")).resolves.toBe(0);

    listed.push(
      { identity: "20@a", pid: 20, ppid: 5, scope },
      { identity: "21@a", pid: 21, ppid: 20, scope: null },
    );
    await expect(containment.liveRoots("run_1")).resolves.toBe(1);

    listed.push({ identity: "30@a", pid: 30, ppid: 1, scope });
    await expect(containment.liveRoots("run_1")).resolves.toBe(2);
  });

  it("unwraps a running supervisor's direct children in liveProcessRoots while liveRoots preserves Linux parking behavior", async () => {
    const listed: { identity: string; pid: number; ppid: number; scope: string | null }[] = [];
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      listProcesses: async () => listed,
      supervisorPids: () => [20],
    });
    const scope = containment.scope("run_1");
    // Supervisor alone (as on Windows where only supervisors are listed) stays 1 root.
    listed.push({ identity: "20@a", pid: 20, ppid: 5, scope });
    await expect(containment.liveRoots("run_1")).resolves.toBe(1);
    await expect(containment.liveProcessRoots("run_1")).resolves.toBe(1);

    // Supervisor + engine + engine's own child is still 1 root.
    listed.push(
      { identity: "21@a", pid: 21, ppid: 20, scope },
      { identity: "22@a", pid: 22, ppid: 21, scope: null },
    );
    await expect(containment.liveRoots("run_1")).resolves.toBe(1);
    await expect(containment.liveProcessRoots("run_1")).resolves.toBe(1);

    // Detached orphan re-parented directly to the Linux subreaper supervisor:
    // - liveProcessRoots reports the true count (2) so containment/sleep audits see it.
    // - liveRoots preserves today's Linux parking outcome (1) so a detached dev server
    //   started by an engine survives until idle eviction, Stop, or retirement.
    listed.push({ identity: "30@a", pid: 30, ppid: 20, scope: null });
    await expect(containment.liveProcessRoots("run_1")).resolves.toBe(2);
    await expect(containment.liveRoots("run_1")).resolves.toBe(1);
  });

  it.runIf(process.platform === "linux")(
    "says of a program in which folder it runs and on which port it answers",
    async () => {
      const folder = realpathSync(mkdtempSync(join(tmpdir(), "places-")));
      const server = spawn(
        process.execPath,
        [
          "-e",
          "const s = require('net').createServer().listen(0, '127.0.0.1', () => console.log(s.address().port))",
        ],
        { cwd: folder, stdio: ["ignore", "pipe", "ignore"] },
      );
      const quiet = spawn("sleep", ["60"], { cwd: homedir(), stdio: "ignore" });
      try {
        const port = await new Promise<string>((resolve) =>
          server.stdout.once("data", (data: Buffer) => resolve(data.toString().trim())),
        );
        const gone = 2 ** 22 + 1;
        await expect(linuxPlaces([server.pid!, quiet.pid!, gone])).resolves.toEqual(
          new Map([
            [server.pid, ` in ${folder}, port ${port}`],
            [quiet.pid, " in ~"],
            [gone, ""],
          ]),
        );
      } finally {
        server.kill();
        quiet.kill();
        rmdirSync(folder);
      }
    },
  );

  it("names what an agent detached by its program and script, never by another argument", async () => {
    const listed: { identity: string; pid: number; ppid: number; scope: string | null }[] = [];
    let supervisors = [20];
    const lines: Record<number, readonly string[]> = {
      19: ["/usr/bin/curl", "-H", "Authorization: Bearer secret"],
      30: ["-bash", "/Users/me/build all.sh", "--token", "secret"],
      34: ["/usr/bin/python3.12", "-c", "login('secret')"],
      35: ["node", "/repo/node_modules/.bin/vitest", "--secret"],
      36: ["mysql", "secret"],
    };
    const processArguments = vi.fn(
      async (pids: readonly number[]) =>
        new Map(pids.flatMap((pid) => (lines[pid] ? [[pid, lines[pid]] as const] : []))),
    );
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      listProcesses: async () => listed,
      supervisorPids: () => supervisors,
      processArguments,
      processPlaces: async () => new Map([[35, " in ~/site, port 3000"]]),
    });
    const scope = containment.scope("run_1");
    // Linux: the engine is the supervisor's first child, and has a child of its own.
    listed.push(
      { identity: "20@100", pid: 20, ppid: 5, scope },
      { identity: "22@120", pid: 22, ppid: 21, scope: null },
      { identity: "21@99999", pid: 21, ppid: 20, scope },
    );
    await expect(containment.detached("run_1")).resolves.toEqual([]);
    expect(processArguments).not.toHaveBeenCalled();
    // 19 was given out again: the lower number started later. 32 ended before it was read.
    listed.push(
      { identity: "19@100000", pid: 19, ppid: 20, scope },
      { identity: "32@100001", pid: 32, ppid: 20, scope },
      { identity: "33@100002", pid: 33, ppid: 19, scope },
      { identity: "34@100003", pid: 34, ppid: 20, scope },
      { identity: "35@100004", pid: 35, ppid: 20, scope },
      { identity: "36@100005", pid: 36, ppid: 20, scope },
    );
    await expect(containment.detached("run_1")).resolves.toEqual([
      { id: "detached:19@100000", program: "curl" },
      { id: "detached:34@100003", program: "python3.12" },
      { id: "detached:35@100004", program: "node vitest in ~/site, port 3000" },
      { id: "detached:36@100005", program: "mysql" },
    ]);

    // A Mac: the supervisor is the engine, and what is detached goes to launchd.
    listed.splice(1);
    listed.push({ identity: "30@Sat Dec 26", pid: 30, ppid: 1, scope });
    await expect(containment.detached("run_1")).resolves.toEqual([
      { id: "detached:30@Sat Dec 26", program: "bash build all.sh" },
    ]);
    // An engine that several Runs share stands outside.
    supervisors = [];
    listed.shift();
    await expect(containment.detached("run_1")).resolves.toHaveLength(1);
  });

  it("names every program beside an engine that several Runs share, also the first", async () => {
    const listed: { identity: string; pid: number; ppid: number; scope: string | null }[] = [];
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      listProcesses: async () => listed,
      supervisorPids: () => [20],
      processArguments: async (pids) => new Map(pids.map((pid) => [pid, ["/bin/job-" + pid]])),
      processPlaces: async () => new Map(),
    });
    // The engine belongs to the Run that started it. Its supervisor adopts what any Run detaches.
    const other = containment.scope("run_first");
    const scope = containment.scope("run_1");
    listed.push(
      { identity: "20@100", pid: 20, ppid: 5, scope: null },
      { identity: "21@110", pid: 21, ppid: 20, scope: other },
      { identity: "30@200", pid: 30, ppid: 20, scope },
    );
    await expect(containment.detached("run_1")).resolves.toMatchObject([{ program: "job-30" }]);
    listed.push({ identity: "31@210", pid: 31, ppid: 20, scope });
    await expect(containment.detached("run_1")).resolves.toMatchObject([
      { program: "job-30" },
      { program: "job-31" },
    ]);
    await expect(containment.detached("run_first")).resolves.toEqual([]);
  });

  it("includes cgroup members that scrubbed their scope marker when counting liveRoots", async () => {
    const listed: { identity: string; pid: number; ppid: number; scope: string | null }[] = [];
    let cgroupProcs = "21\n";
    const fakeFs: ExecutionCgroupFs = {
      accessWritable: () => true,
      exists: () => true,
      mkdir: () => undefined,
      readdir: () => [],
      readFile: () => cgroupProcs,
      rmdir: () => undefined,
      writeFile: () => undefined,
    };
    const cgroups = new LinuxExecutionCgroups({
      installation: "inst",
      root: "/sys/fs/cgroup/test",
      fs: fakeFs,
    });
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      listProcesses: async () => listed,
      supervisorPids: () => [20],
      cgroups,
    });
    const scope = containment.scope("run_1");
    listed.push(
      { identity: "20@a", pid: 20, ppid: 5, scope },
      { identity: "21@a", pid: 21, ppid: 20, scope },
      // Env-scrubbed orphan reparented to PID 1, still held inside the leaf cgroup.
      { identity: "40@a", pid: 40, ppid: 1, scope: null },
    );
    await expect(containment.liveRoots("run_1")).resolves.toBe(1);

    cgroupProcs = "21\n40\n";
    await expect(containment.liveRoots("run_1")).resolves.toBe(2);

    // A live cgroup PID missing from the /proc listing must fail closed.
    cgroupProcs = "21\n999\n";
    await expect(containment.liveRoots("run_1")).resolves.toBe("unverifiable");
  });

  it("counts a group whose commands start and end while it looks, and never takes it for empty", async () => {
    // What a task leaves in the background can be starting in the moment its Run ends.
    let cgroupProcs: number[] = [];
    let next: number[] | undefined;
    const fakeFs: ExecutionCgroupFs = {
      accessWritable: () => true,
      exists: () => true,
      mkdir: () => undefined,
      readdir: () => [],
      readFile: () => cgroupProcs.join("\n"),
      rmdir: () => undefined,
      writeFile: () => undefined,
    };
    let listed: { identity: string; pid: number; ppid: number }[] = [];
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      listProcesses: async () => {
        // What the group holds changes behind the reader's back.
        if (next) cgroupProcs = next;
        return listed.map((process) => ({ ...process, scope: containment.scope("run_1") }));
      },
      supervisorPids: () => [20],
      processArguments: async (pids) => new Map(pids.map((pid) => [pid, [`/bin/job-${pid}`]])),
      cgroups: new LinuxExecutionCgroups({
        installation: "inst",
        root: "/sys/fs/cgroup/test",
        fs: fakeFs,
      }),
    });
    const look = async (before: number[], after = before) => {
      const during = async <T>(count: () => Promise<T>) => {
        cgroupProcs = before;
        next = after;
        return count();
      };
      return {
        liveRoots: await during(() => containment.liveRoots("run_1")),
        liveProcessRoots: await during(() => containment.liveProcessRoots("run_1")),
        detached: (await during(() => containment.detached("run_1")))?.map(
          ({ program }) => program,
        ),
      };
    };
    const nothing = {
      liveRoots: "unverifiable",
      liveProcessRoots: "unverifiable",
      detached: undefined,
    };

    listed = [
      { identity: "20@1", pid: 20, ppid: 5 },
      { identity: "21@2", pid: 21, ppid: 20 },
      { identity: "22@3", pid: 22, ppid: 20 },
    ];
    // 30 has just ended, and 31 starts. The strict count wants to know every process.
    await expect(look([20, 21, 22, 30], [20, 21, 22, 31])).resolves.toEqual({
      liveRoots: 1,
      liveProcessRoots: "unverifiable",
      detached: ["job-22"],
    });

    // Beside a shared engine, all there is can be what an ended process has just started.
    listed = [];
    await expect(look([30], [31])).resolves.toEqual(nothing);
    await expect(look([])).resolves.toEqual({ liveRoots: 0, liveProcessRoots: 0, detached: [] });

    // One that was there the whole time and is not listed proves nothing.
    listed = [{ identity: "20@1", pid: 20, ppid: 5 }];
    await expect(look([20, 21])).resolves.toEqual(nothing);
  });

  it("serviceCgroupOnlyContains allows only Runner and clean parked engines, rejecting orphans, escaped cgroups, and app servers", () => {
    const root = "/sys/fs/cgroup/system.slice/opensteer-pcc-runner.service";
    const dirs = new Map<string, string>();
    const hasDir = (target: string) => dirs.has(target);
    const fs: ExecutionCgroupFs = {
      accessWritable: () => true,
      exists: (target) => {
        if (dirs.has(target)) return true;
        if (target.endsWith("/cgroup.procs"))
          return hasDir(target.slice(0, -"/cgroup.procs".length));
        return false;
      },
      mkdir: () => undefined,
      readdir: (dir) => {
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        const children = new Set<string>();
        for (const key of dirs.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          const first = rest.split("/")[0];
          if (first) children.add(first);
        }
        return [...children];
      },
      readFile: (target) => {
        if (target.endsWith("/cgroup.procs")) {
          const dir = target.slice(0, -"/cgroup.procs".length);
          const value = dirs.get(dir);
          if (value !== undefined) return value;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      rmdir: () => undefined,
      writeFile: () => undefined,
    };
    const cgroups = new LinuxExecutionCgroups({ installation: "inst", root, fs });
    const stats = new Map<number, string>();
    const supervised: { pid: number; environment: Record<string, string> }[] = [];
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      cgroups,
      selfPid: 100,
      supervisedProcesses: () => supervised,
      readProcStat: (pid) => {
        const stat = stats.get(pid);
        if (!stat) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return stat;
      },
    });
    const warmLeaf = cgroups.directoryPath("rbt_a", "warm-1");
    const sharedLeaf = cgroups.directoryPath("rbt_a", "engine-hin_1");
    const appLeaf = cgroups.directoryPath("rbt_a", "app:demo:1");

    // 1. Runner alone -> clean.
    dirs.set(root, "");
    dirs.set(`${root}/runner`, "100\n");
    expect(containment.serviceCgroupOnlyContains([])).toBe(true);

    // 2. Runner + parked warm Claude + idle shared Codex -> clean.
    supervised.push(
      { pid: 200, environment: { [executionScopeVariable]: containment.scope("warm-1") } },
      { pid: 300, environment: { [executionScopeVariable]: containment.scope("engine-hin_1") } },
    );
    dirs.set(`${root}/runner`, "100\n200\n300\n");
    dirs.set(warmLeaf, "201\n");
    dirs.set(sharedLeaf, "301\n");
    stats.set(201, "201 (claude) S 200 200 200 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10");
    stats.set(301, "301 (codex) S 300 300 300 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 11");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(true);

    // 3. Detached nohup orphan inside a parked leaf -> rejected.
    dirs.set(warmLeaf, "201\n202\n");
    stats.set(202, "202 (sleep) S 200 202 202 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);
    dirs.set(warmLeaf, "201\n");

    // 4. Process moved itself into the service root or runner leaf -> rejected.
    dirs.set(root, "404\n");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);
    dirs.set(root, "");
    dirs.set(`${root}/runner`, "100\n200\n300\n405\n");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);
    dirs.set(`${root}/runner`, "100\n200\n300\n");

    // 5. Process moved itself into a rogue sibling (or nested) cgroup -> rejected.
    dirs.set(`${root}/my-daemon`, "");
    dirs.set(`${root}/my-daemon/sub`, "406\n");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);
    dirs.delete(`${root}/my-daemon`);
    dirs.delete(`${root}/my-daemon/sub`);

    // 6. Active app server in another execution leaf -> rejected.
    dirs.set(appLeaf, "501\n");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);
    dirs.set(appLeaf, "");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(true);

    // An engine asked for its models, with the engine's own launcher -> clean. The same
    // program left behind without its supervisor -> rejected.
    supervised.push({ pid: 600, environment: { ...engineQuestion } });
    dirs.set(`${root}/runner`, "100\n200\n300\n600\n601\n602\n");
    stats.set(601, "601 (node) S 600 600 600 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12");
    stats.set(602, "602 (opencode) S 601 600 600 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 13");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(true);
    stats.set(602, "602 (opencode) S 1 600 600 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 13");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);
    supervised.pop();
    dirs.set(`${root}/runner`, "100\n200\n300\n");

    // 7. Leaf process not parented by the parked scope's supervisor -> rejected.
    stats.set(201, "201 (sleep) S 1 201 201 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10");
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);
    stats.delete(201);
    expect(containment.serviceCgroupOnlyContains(["warm-1", "engine-hin_1"])).toBe(false);

    // 8. Without delegated cgroups, fails closed.
    const noCgroup = new ExecutionContainment({ bootId: "rbt_a", dataDirectory: "/data" });
    expect(noCgroup.serviceCgroupOnlyContains([])).toBe(false);

    // 9. With leaves nested under root/runs/, clean parked engines pass while a rogue PID
    // directly inside root/runs/cgroup.procs fails closed.
    const runsDirs = new Map<string, string>();
    const runsFs: ExecutionCgroupFs = {
      ...fs,
      exists: (target) => {
        if (runsDirs.has(target)) return true;
        if (target.endsWith("/cgroup.procs"))
          return runsDirs.has(target.slice(0, -"/cgroup.procs".length));
        return false;
      },
      readdir: (dir) => {
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        const children = new Set<string>();
        for (const key of runsDirs.keys()) {
          if (!key.startsWith(prefix)) continue;
          const first = key.slice(prefix.length).split("/")[0];
          if (first) children.add(first);
        }
        return [...children];
      },
      readFile: (target) => {
        if (target.endsWith("/cgroup.procs")) {
          const val = runsDirs.get(target.slice(0, -"/cgroup.procs".length));
          if (val !== undefined) return val;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    };
    const runsCgroups = new LinuxExecutionCgroups({
      installation: "inst",
      leafRoot: `${root}/runs`,
      root,
      fs: runsFs,
    });
    const runsContainment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: "/data",
      cgroups: runsCgroups,
      selfPid: 100,
      supervisedProcesses: () => [
        { pid: 200, environment: { [executionScopeVariable]: runsContainment.scope("warm-1") } },
      ],
      readProcStat: (pid) =>
        pid === 201
          ? "201 (claude) S 200 200 200 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10"
          : (() => {
              throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            })(),
    });
    const runsWarmLeaf = runsCgroups.directoryPath("rbt_a", "warm-1");
    expect(runsWarmLeaf.startsWith(`${root}/runs/opensteer-`)).toBe(true);
    runsDirs.set(root, "");
    runsDirs.set(`${root}/runner`, "100\n200\n");
    runsDirs.set(`${root}/runs`, "");
    runsDirs.set(runsWarmLeaf, "201\n");
    expect(runsContainment.serviceCgroupOnlyContains(["warm-1"])).toBe(true);
    runsDirs.set(`${root}/runs`, "999\n");
    expect(runsContainment.serviceCgroupOnlyContains(["warm-1"])).toBe(false);
  });

  it.runIf(process.platform === "linux")(
    "counts a detached orphan re-parented to the Linux subreaper supervisor as a second root",
    async () => {
      const containment = new ExecutionContainment({
        bootId: "rbt_subreaper_roots",
        dataDirectory: await dataDirectory(),
        terminationGraceMs: 100,
      });
      const script = `
        const { spawn } = require("node:child_process");
        const middle = spawn(process.execPath, [
          "-e",
          \`
            const { spawn } = require("node:child_process");
            const worker = spawn(process.execPath, [
              "-e",
              'setInterval(() => {}, 1000);'
            ], { detached: true, env: {}, stdio: "ignore" });
            worker.unref();
            process.stdout.write(String(worker.pid) + "\\\\n", () => process.exit(0));
          \`,
        ], { detached: true, env: {}, stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        middle.stdout.on("data", (chunk) => {
          out += chunk.toString("utf8");
          if (out.includes("\\n")) process.stdout.write(out);
        });
        setInterval(() => {}, 1000);
      `;
      const wrapped = containment.wrap(
        "run_orphan",
        (input) => input,
      )({
        args: ["-e", script],
        cwd: tmpdir(),
        environment: { PATH: process.env.PATH ?? "" },
        executable: process.execPath,
      });
      const supervisedProc = spawnSupervised({ ...wrapped, output: "raw", stdin: "closed" });
      const supervisorPid = supervisedProc.child.pid!;
      const [line] = await withTimeout(
        (async () => {
          for await (const chunk of supervisedProc.stdout)
            return chunk.toString("utf8").split("\n");
          return [];
        })(),
        5_000,
        { timeoutError: () => new Error("Orphan worker never reported its PID") },
      );
      const workerPid = Number(line);
      expect(workerPid).toBeGreaterThan(0);
      spawned.push(workerPid);

      // Wait until the middle launcher has exited and Linux has re-parented the
      // detached worker directly onto opensteer-process-supervisor (PR_SET_CHILD_SUBREAPER).
      await vi.waitFor(
        () => {
          const stat = readFileSync(`/proc/${workerPid}/stat`, "latin1");
          const close = stat.lastIndexOf(")");
          const workerPpid = Number(stat.slice(close + 2).split(" ")[1]);
          expect(workerPpid).toBe(supervisorPid);
        },
        { timeout: 3_000 },
      );

      try {
        await expect(containment.liveProcessRoots("run_orphan")).resolves.toBe(2);
        await expect(containment.liveRoots("run_orphan")).resolves.toBe(1);
      } finally {
        await expect(containment.terminate("run_orphan")).resolves.toBe("proven");
        await expect(containment.liveProcessRoots("run_orphan")).resolves.toBe(0);
        await expect(containment.liveRoots("run_orphan")).resolves.toBe(0);
      }
    },
  );
});

describe("ExecutionContainment from supervised scopes, as on Windows", () => {
  /** Starts `script` under the supervisor in `executionId`, once it has printed its child's pid. */
  async function supervised(
    containment: ExecutionContainment,
    executionId: string,
    script: string,
  ) {
    const launch = containment.wrap(
      executionId,
      (input) => input,
    )({
      args: [
        "-e",
        `const c=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});console.log(c.pid);${script}`,
      ],
      cwd: tmpdir(),
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
    });
    const child = spawnSupervised({ ...launch, output: "raw", stdin: "closed" });
    const [line] = await withTimeout(
      (async () => {
        for await (const chunk of child.stdout) return chunk.toString("utf8").split("\n");
        return [];
      })(),
      5_000,
      { timeoutError: () => new Error("The supervised target never reported its child") },
    );
    const childPid = Number(line);
    expect(childPid).toBeGreaterThan(0);
    spawned.push(childPid);
    return { child, childPid };
  }

  it("counts each running supervisor as one tree and proves a stopped tree gone", async () => {
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: await dataDirectory(),
      platform: "win32",
      terminationGraceMs: 100,
    });
    await expect(containment.liveRoots("run_1")).resolves.toBe(0);
    const first = await supervised(containment, "run_1", "setInterval(()=>{},1000)");
    const stubborn = await supervised(
      containment,
      "run_1",
      `process.on("SIGTERM",()=>{});process.on("SIGBREAK",()=>{});setInterval(()=>{},1000)`,
    );
    const other = await supervised(containment, "run_2", "setInterval(()=>{},1000)");
    await expect(containment.liveRoots("run_1")).resolves.toBe(2);

    await expect(containment.terminate("run_1")).resolves.toBe("proven");
    await expect(containment.liveRoots("run_1")).resolves.toBe(0);
    for (const { childPid } of [first, stubborn]) expect(() => process.kill(childPid, 0)).toThrow();
    expect(() => process.kill(other.childPid, 0)).not.toThrow();
    await expect(containment.reapEarlierBoots()).resolves.toBe("proven");
    await expect(containment.liveRoots("run_2")).resolves.toBe(1);
    await other.child.terminate();
  });
});

describe("ExecutionContainment when many executions end together", () => {
  it("reads the computer's processes once for all that ask before it begins", async () => {
    const listProcesses = vi.fn(async () => []);
    const containment = new ExecutionContainment({
      bootId: "boot",
      dataDirectory: "/data",
      listProcesses,
      platform: "linux",
    });
    const proofs = await Promise.all(
      Array.from({ length: 50 }, (_, index) => containment.terminate(`run-${index}`)),
    );
    expect(proofs).toEqual(Array.from({ length: 50 }, () => "proven"));
    expect(listProcesses).toHaveBeenCalledTimes(1);
  });

  it("proves an execution gone only by a listing that began after its end was asked for", async () => {
    const signalled = vi.fn();
    type Listed = {
      readonly identity: string;
      readonly pid: number;
      readonly ppid: number;
      readonly scope: string;
      readonly signal: typeof signalled;
    };
    const listings: PromiseWithResolvers<readonly Listed[]>[] = [];
    const listProcesses = () => {
      const listing = Promise.withResolvers<readonly Listed[]>();
      listings.push(listing);
      return listing.promise;
    };
    const containment = new ExecutionContainment({
      bootId: "boot",
      dataDirectory: "/data",
      listProcesses,
      platform: "linux",
      probeAlive: () => "gone",
    });
    const first = containment.terminate("first");
    await vi.waitFor(() => expect(listings).toHaveLength(1));

    // The first listing is under way and may already have passed where these are found.
    const settled = vi.fn();
    const later = ["second", "third"].map((id) => containment.terminate(id));
    void Promise.all(later).then(settled);
    listings[0]!.resolve([]);
    await expect(first).resolves.toBe("proven");
    await vi.waitFor(() => expect(listings).toHaveLength(2));
    expect(settled).not.toHaveBeenCalled();

    // The second one still runs: the third is proven gone by the same listing, the second is not.
    const running = {
      identity: "4242@1",
      pid: 4242,
      ppid: 1,
      scope: containment.scope("second"),
      signal: signalled,
    };
    listings[1]!.resolve([running]);
    await expect(later[1]).resolves.toBe("proven");
    await vi.waitFor(() => expect(listings).toHaveLength(3));
    expect(signalled).toHaveBeenCalledWith("SIGTERM");
    expect(settled).not.toHaveBeenCalled();
    listings[2]!.resolve([]);
    await expect(later[0]).resolves.toBe("proven");
  });

  it("goes on after a listing that failed", async () => {
    const listProcesses = vi
      .fn(async () => [])
      .mockRejectedValueOnce(new Error("Could not list processes"));
    const containment = new ExecutionContainment({
      bootId: "boot",
      dataDirectory: "/data",
      listProcesses,
      platform: "linux",
    });
    await expect(containment.terminate("first")).rejects.toThrow("Could not list processes");
    await expect(containment.terminate("second")).resolves.toBe("proven");
  });
});

describe("ExecutionContainment without process environments", () => {
  it("says it cannot verify rather than claiming proof", async () => {
    const containment = new ExecutionContainment({
      bootId: "rbt_a",
      dataDirectory: await dataDirectory(),
      platform: "freebsd",
    });
    await expect(containment.liveRoots("run_1")).resolves.toBe("unverifiable");
    await expect(containment.terminate("run_1")).resolves.toBe("unverifiable");
    await expect(containment.reapEarlierBoots()).resolves.toBe("unverifiable");
    await expect(containment.reapBoot()).resolves.toBe("unverifiable");
  });
});

describe("ExecutionContainment under memory pressure", () => {
  const launchOf = (containment: ExecutionContainment, script: string) =>
    containment.wrap(
      "run_oom",
      (input) => input,
    )({
      args: ["-e", script, "a", "b c"],
      cwd: tmpdir(),
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
    });
  async function output(launch: ReturnType<ReturnType<ExecutionContainment["wrap"]>>) {
    const child = spawn(launch.executable, [...launch.args], {
      cwd: launch.cwd,
      env: { ...launch.environment },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    const [code] = (await withTimeout(once(child, "exit"), 10_000, {
      timeoutError: () => new Error("The wrapped launch never exited"),
    })) as [number | null];
    return { code, out };
  }
  const printArguments = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";

  it("leaves a launch as it is off Linux, or where Linux has no shell to raise its score", async () => {
    const directory = await dataDirectory();
    for (const containment of [
      new ExecutionContainment({ bootId: "rbt_oom", dataDirectory: directory, platform: "darwin" }),
      new ExecutionContainment({
        bootId: "rbt_oom",
        dataDirectory: directory,
        oomShell: join(directory, "no-shell"),
        platform: "linux",
      }),
    ])
      expect(launchOf(containment, printArguments)).toMatchObject({
        args: ["-e", printArguments, "a", "b c"],
        executable: process.execPath,
      });
  });

  it.runIf(platformVerifies)(
    "starts a Linux launch through a shell that raises its score and runs it unchanged, even where the score cannot be written",
    async () => {
      // Forced on here: off Linux there is no /proc/self/oom_score_adj to write, and the launch
      // must still run exactly as asked.
      const launch = launchOf(
        new ExecutionContainment({
          bootId: "rbt_oom",
          dataDirectory: await dataDirectory(),
          platform: "linux",
        }),
        printArguments,
      );
      expect(launch.executable).toBe("/bin/sh");
      await expect(output(launch)).resolves.toEqual({
        code: 0,
        out: JSON.stringify(["a", "b c"]),
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "prefers a command over the engine and shell waiting for its result",
    async () => {
      const containment = new ExecutionContainment({
        bootId: "rbt_oom",
        dataDirectory: await dataDirectory(),
      });
      // Machine access supplies its own contained launch inside the Run's wrapper.
      const machine = containment.wrap("run_oom", (input) => input);
      const wrap = containment.wrap("run_oom", machine);
      const base = { cwd: tmpdir(), environment: { PATH: process.env.PATH ?? "" } };
      const command = wrap(
        {
          ...base,
          executable: "/bin/sh",
          args: ["-c", "cat /proc/$$/oom_score_adj; cat /proc/self/oom_score_adj"],
        },
        "command",
      );
      const engine = wrap({
        ...base,
        executable: "/bin/sh",
        args: [
          "-c",
          'cat /proc/$$/oom_score_adj; "$@"; cat /proc/$$/oom_score_adj',
          "engine",
          command.executable,
          ...command.args,
        ],
      });
      await expect(output(engine)).resolves.toEqual({ code: 0, out: "500\n1000\n1000\n500\n" });
    },
  );
});
