import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  discoverDelegatedCgroupRoot,
  enableExecutionMemory,
  enableRunsMemoryDomain,
  executionCgroupRootVariable,
  LinuxExecutionCgroups,
  parseCgroupV2Path,
  parsePositiveMemoryLimitBytes,
  runsMemoryLimitBytes,
  runsMemoryMax,
  runsMemoryReserveBytes,
  verifyDelegatedCgroupRoot,
  type ExecutionCgroupFs,
} from "./execution-cgroup.js";
import { ExecutionContainment, executionScopeVariable } from "./execution-containment.js";

class FakeCgroupFs implements ExecutionCgroupFs {
  readonly dirs = new Set<string>();
  readonly files = new Map<string, string>();
  readonly writable = new Set<string>();
  readonly onWrite = new Map<string, (data: string) => void>();

  addDir(
    dir: string,
    options: { writable?: boolean; withKill?: boolean; withMemoryMax?: boolean } = {},
  ): void {
    this.dirs.add(dir);
    if (options.writable !== false) this.writable.add(dir);
    this.files.set(path.posix.join(dir, "cgroup.controllers"), "cpu memory pids\n");
    this.files.set(path.posix.join(dir, "cgroup.procs"), "");
    this.files.set(path.posix.join(dir, "cgroup.events"), "populated 0\nfrozen 0\n");
    if (options.withKill !== false) {
      this.files.set(path.posix.join(dir, "cgroup.kill"), "");
    }
    if (options.withMemoryMax !== false) {
      this.files.set(path.posix.join(dir, "memory.max"), "max\n");
      this.files.set(path.posix.join(dir, "memory.oom.group"), "0\n");
    }
    this.files.set(path.posix.join(dir, "cgroup.subtree_control"), "");
  }

  accessWritable(target: string): boolean {
    return this.writable.has(target);
  }

  exists(target: string): boolean {
    return this.dirs.has(target) || this.files.has(target);
  }

  mkdir(target: string): void {
    if (!this.dirs.has(target)) {
      this.addDir(target);
    }
  }

  readdir(target: string): readonly string[] {
    const prefix = `${target}/`;
    const names = new Set<string>();
    for (const dir of this.dirs) {
      if (!dir.startsWith(prefix)) continue;
      const rest = dir.slice(prefix.length);
      if (!rest.includes("/")) names.add(rest);
    }
    return [...names];
  }

  readFile(target: string): string {
    const value = this.files.get(target);
    if (value === undefined) throw new Error(`ENOENT: ${target}`);
    return value;
  }

  rmdir(target: string): void {
    this.dirs.delete(target);
    for (const key of this.files.keys()) {
      if (key.startsWith(`${target}/`)) this.files.delete(key);
    }
  }

  writeFile(target: string, data: string): void {
    // The kernel adds a controller to those already on.
    const adds = path.posix.basename(target) === "cgroup.subtree_control" && data.startsWith("+");
    this.files.set(target, adds ? `${this.files.get(target)} ${data.slice(1)}`.trim() : data);
    this.onWrite.get(target)?.(data);
  }
}

describe("LinuxExecutionCgroups", () => {
  it("moves the Runner into a leaf before distributing memory to execution groups", () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/unit");
    fs.files.set("/unit/cgroup.procs", String(process.pid));
    fs.files.set("/unit/cgroup.subtree_control", "cpu");
    fs.onWrite.set("/unit/cgroup.subtree_control", (value) => {
      expect(value).toBe("+memory");
      expect(fs.files.get("/unit/runner/cgroup.procs")).toBe(String(process.pid));
      fs.files.set("/unit/cgroup.subtree_control", "cpu memory");
    });
    expect(enableExecutionMemory("/unit", fs)).toBe(true);
    expect(enableExecutionMemory("/unit", fs)).toBe(true);
  });

  it("leaves other service processes alone and tolerates denied delegation", () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/unit");
    fs.files.set("/unit/cgroup.procs", process.pid + "\n123");
    fs.files.set("/unit/cgroup.subtree_control", "");
    expect(enableExecutionMemory("/unit", fs)).toBe(false);
    expect(fs.exists("/unit/runner")).toBe(false);
    fs.files.set("/unit/cgroup.procs", "");
    fs.onWrite.set("/unit/cgroup.subtree_control", () => {
      throw new Error("EACCES");
    });
    expect(enableExecutionMemory("/unit", fs)).toBe(false);
  });

  it("shares a busy processor between the Runner and the Runs, and gives a person's Run more of it", () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/unit");
    fs.files.set("/unit/cgroup.procs", String(process.pid));
    expect(enableExecutionMemory("/unit", fs)).toBe(true);
    const leafRoot = enableRunsMemoryDomain("/unit", 1_073_741_824, fs)!;
    expect(fs.files.get("/unit/cgroup.subtree_control")).toBe("memory cpu");
    expect(fs.files.get("/unit/runs/cgroup.subtree_control")).toBe("memory cpu");

    const cgroups = new LinuxExecutionCgroups({ fs, installation: "i", leafRoot, root: "/unit" });
    const weightOf = (executionId: string, asked?: boolean) => {
      const dir = cgroups.directoryPath("rbt_1", executionId);
      fs.addDir(dir);
      fs.files.set(path.posix.join(dir, "cpu.weight"), "100\n");
      expect(cgroups.prepare("rbt_1", executionId, asked)).toBe(dir);
      return Number(fs.files.get(path.posix.join(dir, "cpu.weight")));
    };
    const agents = weightOf("run_agents");
    expect(agents).toBe(100);
    expect(weightOf("run_persons", true)).toBeGreaterThan(agents);
    // One process answers for every Run of its engine, a person's among them.
    expect(weightOf("engine-hin_1")).toBe(weightOf("run_persons", true));

    // An engine kept warm goes from a person's Run back to an agent's.
    const warm = cgroups.prepare("rbt_1", "run_persons", false)!;
    expect(fs.files.get(path.posix.join(warm, "cpu.weight"))).toBe("100\n");
  });

  it("keeps memory and containment where the kernel will not share the processor", () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/unit");
    fs.onWrite.set("/unit/cgroup.subtree_control", (value) => {
      if (value === "+cpu") throw new Error("EBUSY");
      fs.files.set("/unit/cgroup.subtree_control", "memory");
    });
    expect(enableExecutionMemory("/unit", fs)).toBe(true);
    const cgroups = new LinuxExecutionCgroups({ fs, installation: "i", root: "/unit" });
    expect(cgroups.prepare("rbt_1", "run_1", true)).toBe(cgroups.directoryPath("rbt_1", "run_1"));
  });

  it("parses /proc/self/cgroup and discovers delegated cgroup v2 roots only on Linux", () => {
    expect(parseCgroupV2Path("0::/user.slice/user-1000.slice/opensteer.service\n")).toBe(
      "/user.slice/user-1000.slice/opensteer.service",
    );
    expect(parseCgroupV2Path("1:name=systemd:/legacy\n")).toBeNull();

    const fs = new FakeCgroupFs();
    fs.files.set("/proc/self/cgroup", "0::/user.slice/opensteer\n");
    fs.addDir("/sys/fs/cgroup/user.slice/opensteer", { writable: true });

    expect(discoverDelegatedCgroupRoot({ env: {}, fs, platform: "darwin" })).toBeNull();
    expect(discoverDelegatedCgroupRoot({ env: {}, fs, platform: "linux" })).toBe(
      "/sys/fs/cgroup/user.slice/opensteer",
    );

    fs.writable.delete("/sys/fs/cgroup/user.slice/opensteer");
    expect(discoverDelegatedCgroupRoot({ env: {}, fs, platform: "linux" })).toBeNull();

    fs.addDir("/custom/cgroup", { writable: true });
    expect(
      discoverDelegatedCgroupRoot({
        env: { [executionCgroupRootVariable]: "/custom/cgroup" },
        fs,
        platform: "linux",
      }),
    ).toBe("/custom/cgroup");

    expect(parsePositiveMemoryLimitBytes("1073741824")).toBe(1_073_741_824);
    expect(parsePositiveMemoryLimitBytes("1024")).toBeUndefined();
    expect(parsePositiveMemoryLimitBytes("invalid")).toBeUndefined();

    // Startup self-test probes child creation and cgroup.procs write, cleaning up its throwaway leaf.
    const probeRoot = "/custom/cgroup";
    expect(verifyDelegatedCgroupRoot(probeRoot, { fs, runProbe: () => true })).toBe(true);
    expect(fs.readdir(probeRoot)).toEqual([]);
    expect(verifyDelegatedCgroupRoot(probeRoot, { fs, runProbe: () => false })).toBe(false);
    expect(fs.readdir(probeRoot)).toEqual([]);
  });

  it("prepares per-execution cgroups with memory.max, wraps launch into cgroup.procs, and kills via cgroup.kill", async () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/sys/fs/cgroup/opensteer", { writable: true });
    const cgroups = new LinuxExecutionCgroups({
      fs,
      installation: "inst-1",
      killSettleMs: 200,
      memoryMaxBytes: 1_536 * 1024 * 1024,
      pollMs: 10,
      root: "/sys/fs/cgroup/opensteer",
    });

    const dir = cgroups.prepare("rbt_boot1", "run_1");
    expect(dir).toBeTruthy();
    expect(fs.files.get(path.posix.join(dir!, "memory.max"))).toBe(`${1_536 * 1024 * 1024}\n`);

    const wrapped = cgroups.wrapLaunch(dir!, {
      args: ["--flag", "value"],
      cwd: "/work",
      environment: { FOO: "bar" },
      executable: "/usr/bin/opencode",
    });
    expect(wrapped.executable).toBe("/bin/sh");
    expect(wrapped.args).toEqual([
      "-c",
      'printf "%s\\n" "$$" > "$1/cgroup.procs" 2>/dev/null || true; shift && exec "$@"',
      "--",
      dir,
      "/usr/bin/opencode",
      "--flag",
      "value",
    ]);

    // Simulate a live process inside the cgroup that exits when cgroup.kill receives "1\n".
    fs.files.set(path.posix.join(dir!, "cgroup.procs"), "4242\n");
    fs.files.set(path.posix.join(dir!, "cgroup.events"), "populated 1\nfrozen 0\n");
    fs.onWrite.set(path.posix.join(dir!, "cgroup.kill"), (data) => {
      if (data.trim() === "1") {
        fs.files.set(path.posix.join(dir!, "cgroup.procs"), "");
        fs.files.set(path.posix.join(dir!, "cgroup.events"), "populated 0\nfrozen 0\n");
      }
    });

    await expect(cgroups.killAndVerify("rbt_boot1", "run_1")).resolves.toBe("proven");
    expect(fs.dirs.has(dir!)).toBe(false);
  });

  it("falls back to SIGKILLing cgroup.procs when cgroup.kill is absent and returns unknown if processes survive", async () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/sys/fs/cgroup/opensteer", { writable: true });
    const killed: Array<[number, NodeJS.Signals]> = [];
    const cgroups = new LinuxExecutionCgroups({
      fs,
      installation: "inst-1",
      killPid: (pid, sig) => {
        killed.push([pid, sig]);
        if (pid === 777) {
          fs.files.set(path.posix.join(dir!, "cgroup.procs"), "");
          fs.files.set(path.posix.join(dir!, "cgroup.events"), "populated 0\nfrozen 0\n");
        }
      },
      killSettleMs: 120,
      pollMs: 10,
      root: "/sys/fs/cgroup/opensteer",
    });

    const dir = cgroups.prepare("rbt_boot1", "run_2");
    fs.files.delete(path.posix.join(dir!, "cgroup.kill"));
    fs.files.set(path.posix.join(dir!, "cgroup.procs"), "777\n");
    fs.files.set(path.posix.join(dir!, "cgroup.events"), "populated 1\nfrozen 0\n");

    await expect(cgroups.killAndVerify("rbt_boot1", "run_2")).resolves.toBe("proven");
    expect(killed).toEqual([[777, "SIGKILL"]]);

    // Stuck process in D-state must return "unknown", never "proven".
    const stuckDir = cgroups.prepare("rbt_boot1", "run_stuck");
    fs.files.set(path.posix.join(stuckDir!, "cgroup.procs"), "888\n");
    fs.files.set(path.posix.join(stuckDir!, "cgroup.events"), "populated 1\nfrozen 0\n");
    await expect(cgroups.killAndVerify("rbt_boot1", "run_stuck")).resolves.toBe("unknown");
  });

  it("computes runs/ memory.max as total minus 1,280 MiB and enables runs/ outside runner/", () => {
    const mib = 1024 * 1024;
    expect(runsMemoryReserveBytes).toBe(1_280 * mib);
    // 7,934 MiB e2-standard-2 -> 6,654 MiB page-aligned
    expect(runsMemoryLimitBytes(8_319_655_936)).toBe(6_977_478_656);
    expect(runsMemoryLimitBytes(4_096 * mib)).toBe(2_816 * mib);
    // Tiny hosts below reserve + 512 MiB floor do not get capped
    expect(runsMemoryLimitBytes(1_536 * mib)).toBeUndefined();
    expect(runsMemoryLimitBytes(0)).toBeUndefined();

    const fs = new FakeCgroupFs();
    fs.addDir("/unit");
    fs.files.set("/unit/cgroup.procs", String(process.pid));
    fs.files.set("/unit/cgroup.subtree_control", "");
    expect(enableExecutionMemory("/unit", fs)).toBe(true);

    const limit = runsMemoryLimitBytes(8_319_655_936)!;
    const runsRoot = enableRunsMemoryDomain("/unit", limit, fs);
    expect(runsRoot).toBe("/unit/runs");
    expect(fs.files.get("/unit/runs/memory.max")).toBe(`${limit}\n`);
    expect(fs.files.get("/unit/runs/cgroup.subtree_control")).toBe("memory cpu");
    // Runner remains outside runs/ with no memory.max cap.
    expect(fs.files.get("/unit/runner/cgroup.procs")).toBe(String(process.pid));
    expect(fs.files.get("/unit/runner/memory.max")).toBe("max\n");

    // Idempotent on second call.
    expect(enableRunsMemoryDomain("/unit", limit, fs)).toBe("/unit/runs");

    // Out of memory the kernel ends one process, the command that grew, and never the whole Run:
    // the agent reads "Killed" and goes on.
    const cgroups = new LinuxExecutionCgroups({
      fs,
      installation: "inst-1",
      leafRoot: runsRoot!,
      root: "/unit",
    });
    const runLeaf = cgroups.prepare("rbt_cur", "run_1")!;
    const sharedLeaf = cgroups.prepare("rbt_cur", "engine-hin_1")!;
    expect(runLeaf.startsWith("/unit/runs/opensteer-")).toBe(true);
    expect(sharedLeaf.startsWith("/unit/runs/opensteer-")).toBe(true);
    expect(fs.files.get(path.posix.join(runLeaf, "memory.oom.group"))).toBe("0\n");
    expect(fs.files.get(path.posix.join(sharedLeaf, "memory.oom.group"))).toBe("0\n");

    // Pre-upgrade stale leaf sitting directly under /unit is still reaped alongside /unit/runs.
    const legacyLeaf = path.posix.join("/unit", cgroups.directoryName("rbt_old", "run_old"));
    fs.addDir(legacyLeaf);
    const runsStaleLeaf = cgroups.prepare("rbt_old", "run_old2")!;
    expect(fs.dirs.has(legacyLeaf)).toBe(true);
    expect(fs.dirs.has(runsStaleLeaf)).toBe(true);
    return cgroups.reapEarlierBoots("rbt_cur").then((proof) => {
      expect(proof).toBe("proven");
      expect(fs.dirs.has(legacyLeaf)).toBe(false);
      expect(fs.dirs.has(runsStaleLeaf)).toBe(false);
      expect(fs.dirs.has(runLeaf)).toBe(true);
    });
  });

  it("leaves runs/ without a limit where the kernel itself ends a process instead of thrashing", () => {
    // At runs/memory.max with no swap the kernel evicts the programs' own pages, reads them back
    // from the disk and ends nothing: every Run stands still. lru_gen/min_ttl_ms prevents that,
    // but only while the whole computer runs short, never at a cgroup's limit.
    const total = 16 * 1024 ** 3;
    const guard = (enabled: string, minTtlMs: string) => {
      const fs = new FakeCgroupFs();
      fs.files.set("/sys/kernel/mm/lru_gen/enabled", enabled);
      fs.files.set("/sys/kernel/mm/lru_gen/min_ttl_ms", minTtlMs);
      return fs;
    };
    const limit = runsMemoryLimitBytes(total)!;
    expect(runsMemoryMax(total, total, guard("0x0007\n", "1000\n"))).toBe("max");
    // Off, an older kernel, or the working-set clock itself off: the limit stays.
    expect(runsMemoryMax(total, total, guard("0x0007\n", "0\n"))).toBe(limit);
    expect(runsMemoryMax(total, total, guard("0x0000\n", "1000\n"))).toBe(limit);
    expect(runsMemoryMax(total, total, new FakeCgroupFs())).toBe(limit);
    // Inside a smaller limit of its own the computer never runs short, so the limit stays.
    expect(runsMemoryMax(total / 2, total, guard("0x0007\n", "1000\n"))).toBe(
      runsMemoryLimitBytes(total / 2),
    );
    expect(runsMemoryMax(0, 0, new FakeCgroupFs())).toBeUndefined();

    const fs = new FakeCgroupFs();
    fs.addDir("/unit");
    fs.onWrite.set("/unit/runs/cgroup.subtree_control", () => {
      fs.files.set("/unit/runs/cgroup.subtree_control", "memory");
    });
    expect(enableRunsMemoryDomain("/unit", "max", fs)).toBe("/unit/runs");
    expect(fs.files.get("/unit/runs/memory.max")).toBe("max\n");
  });

  it("scans runs/ on reap, readProcs, and killAndVerify even when domain setup falls back to leafRoot === root, and fails closed when runs/ is unreadable", async () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/unit");
    fs.addDir("/unit/runs");

    // Current boot fell back to leafRoot === root (e.g. enableRunsMemoryDomain refused).
    const cgroups = new LinuxExecutionCgroups({
      fs,
      installation: "inst-1",
      killSettleMs: 120,
      leafRoot: "/unit",
      pollMs: 10,
      root: "/unit",
    });

    const staleInRuns = path.posix.join("/unit/runs", cgroups.directoryName("rbt_old", "run_old"));
    fs.addDir(staleInRuns);
    fs.files.set(path.posix.join(staleInRuns, "cgroup.procs"), "6101\n");
    fs.files.set(path.posix.join(staleInRuns, "cgroup.events"), "populated 1\nfrozen 0\n");
    fs.onWrite.set(path.posix.join(staleInRuns, "cgroup.kill"), (data) => {
      if (data.trim() === "1") {
        fs.files.set(path.posix.join(staleInRuns, "cgroup.procs"), "");
        fs.files.set(path.posix.join(staleInRuns, "cgroup.events"), "populated 0\nfrozen 0\n");
      }
    });

    // Live process reader and killAndVerify also see leaves under runs/ regardless of leafRoot.
    const curInRuns = path.posix.join("/unit/runs", cgroups.directoryName("rbt_cur", "run_cur"));
    fs.addDir(curInRuns);
    fs.files.set(path.posix.join(curInRuns, "cgroup.procs"), "6202\n");
    fs.files.set(path.posix.join(curInRuns, "cgroup.events"), "populated 1\nfrozen 0\n");
    fs.onWrite.set(path.posix.join(curInRuns, "cgroup.kill"), (data) => {
      if (data.trim() === "1") {
        fs.files.set(path.posix.join(curInRuns, "cgroup.procs"), "");
        fs.files.set(path.posix.join(curInRuns, "cgroup.events"), "populated 0\nfrozen 0\n");
      }
    });

    expect(cgroups.readProcs("rbt_old", "run_old")).toEqual([6101]);
    expect(cgroups.readProcs("rbt_cur", "run_cur")).toEqual([6202]);

    await expect(cgroups.reapEarlierBoots("rbt_cur")).resolves.toBe("proven");
    expect(fs.dirs.has(staleInRuns)).toBe(false);
    expect(fs.dirs.has(curInRuns)).toBe(true);

    await expect(cgroups.killAndVerify("rbt_cur", "run_cur")).resolves.toBe("proven");
    expect(fs.dirs.has(curInRuns)).toBe(false);

    // An existing runs/ that cannot be read must fail closed ("unknown" / null), never "proven".
    const origReaddir = fs.readdir.bind(fs);
    const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    fs.readdir = (target) => {
      if (target === "/unit/runs") throw eacces;
      return origReaddir(target);
    };
    const origReadFile = fs.readFile.bind(fs);
    fs.readFile = (target) => {
      if (target === "/unit/runs/cgroup.procs") throw eacces;
      return origReadFile(target);
    };

    await expect(cgroups.reapEarlierBoots("rbt_cur")).resolves.toBe("unknown");
    await expect(cgroups.reapBoot("rbt_cur")).resolves.toBe("unknown");
    expect(cgroups.readProcs("rbt_cur", "run_any")).toBeNull();
    await expect(cgroups.killAndVerify("rbt_cur", "run_any")).resolves.toBe("unknown");
    expect(cgroups.readSubtreeProcs()).toBeNull();
  });

  it("integrates with ExecutionContainment for wrap, terminate, and reapEarlierBoots", async () => {
    const fs = new FakeCgroupFs();
    fs.addDir("/sys/fs/cgroup/opensteer", { writable: true });
    const cgroups = new LinuxExecutionCgroups({
      fs,
      installation: "inst-containment",
      killSettleMs: 150,
      pollMs: 10,
      root: "/sys/fs/cgroup/opensteer",
    });

    const staleDir = cgroups.prepare("rbt_oldboot", "run_stale")!;
    fs.files.set(path.posix.join(staleDir, "cgroup.procs"), "5001\n");
    fs.files.set(path.posix.join(staleDir, "cgroup.events"), "populated 1\nfrozen 0\n");
    fs.onWrite.set(path.posix.join(staleDir, "cgroup.kill"), () => {
      fs.files.set(path.posix.join(staleDir, "cgroup.procs"), "");
      fs.files.set(path.posix.join(staleDir, "cgroup.events"), "populated 0\nfrozen 0\n");
    });

    const containment = new ExecutionContainment({
      bootId: "rbt_current",
      cgroups,
      dataDirectory: "/var/lib/opensteer",
      listProcesses: vi.fn(async () => []),
      platform: "linux",
    });

    const wrapped = containment.wrap(
      "run_active",
      (launch) => launch,
    )({
      args: ["start"],
      cwd: "/work",
      environment: {},
      executable: "/usr/bin/claude",
    });
    expect(wrapped.environment[executionScopeVariable]).toContain("rbt_current.run_active");
    expect(wrapped.executable).toBe("/bin/sh");

    const activeDir = cgroups.directoryPath("rbt_current", "run_active");
    expect(fs.dirs.has(activeDir)).toBe(true);

    // Reaping earlier boots kills the stale boot's cgroup while keeping the current boot's cgroup.
    await expect(containment.reapEarlierBoots()).resolves.toBe("proven");
    expect(fs.dirs.has(staleDir)).toBe(false);
    expect(fs.dirs.has(activeDir)).toBe(true);

    // Terminating the active run cleans up its cgroup.
    await expect(containment.terminate("run_active")).resolves.toBe("proven");
    expect(fs.dirs.has(activeDir)).toBe(false);
  });
});
