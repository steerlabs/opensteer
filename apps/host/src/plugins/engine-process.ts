import {
  processSupervisorExecutableVariable,
  windowsSupervisorDrained,
  writeProcessControl,
} from "@opensteer/shared/processControl";
import { isAbsolute } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readlink } from "node:fs/promises";
import { isNodeError } from "@opensteer/shared/nodeError";
import { promisify } from "node:util";
import { z } from "zod";
import type { PluginExecutionRecord } from "@opensteer/database";

export type EngineProcess = NonNullable<PluginExecutionRecord["engineProcess"]>;

export async function engineProcessNamespace(): Promise<string | null> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await promisify(execFile)("/usr/sbin/sysctl", [
        "-n",
        "kern.bootsessionuuid",
      ]);
      return stdout.trim() || null;
    }
    if (process.platform === "linux") {
      const [bootId, namespace, initStat] = await Promise.all([
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        readlink("/proc/self/ns/pid"),
        readFile("/proc/1/stat", "utf8"),
      ]);
      const initStart = initStat.slice(initStat.lastIndexOf(")") + 2).split(" ")[19];
      if (initStart) return `${bootId.trim()}:${namespace}:${initStart}`;
    }
    if (process.platform === "win32") return (await windowsProcesses()).namespace;
  } catch {
    return null;
  }
  return null;
}

export async function engineProcessMachineId(): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/sbin/ioreg",
      ["-rd1", "-c", "IOPlatformExpertDevice"],
      { timeout: 2_000 },
    );
    const uuid = /"IOPlatformUUID"\s*=\s*"([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})"/iu
      .exec(stdout)?.[1]
      ?.toLowerCase();
    if (uuid && uuid !== "00000000-0000-0000-0000-000000000000")
      return createHash("sha256").update(uuid).digest("hex");
  } catch {
    return null;
  }
  return null;
}

const WindowsProcessesSchema = z.object({ namespace: z.string().min(1), running: z.boolean() });

/**
 * What the process supervisor learns from Windows: which start of which computer this is, and
 * whether a process of `tree` runs, or a child of one. It rejects when that cannot be told.
 */
async function windowsProcesses(...tree: string[]) {
  const supervisor = process.env[processSupervisorExecutableVariable];
  if (!supervisor) throw new Error(`${processSupervisorExecutableVariable} is not set`);
  const { stdout } = await promisify(execFile)(supervisor, ["processes", ...tree], {
    timeout: 10_000,
    windowsHide: true,
  });
  return WindowsProcessesSchema.parse(JSON.parse(stdout));
}

/**
 * Whether nothing of an earlier engine runs any more, so that what it was sent is over, however it
 * ended. False when nobody can tell: its calls then stay open.
 */
export async function engineProcessGroupGone(
  engine: EngineProcess,
  namespace: string | null,
  machineId?: string | null,
): Promise<boolean> {
  if (!namespace || (engine.machineId && machineId && engine.machineId !== machineId)) return false;
  if (namespace !== engine.namespace) return Boolean(machineId && machineId === engine.machineId);
  // Windows has no process groups, and gives an ended process's number to another.
  if (process.platform === "win32")
    return engine.tree
      ? windowsProcesses(engine.tree).then(
          (now) => now.namespace === namespace && !now.running,
          () => false,
        )
      : false;
  try {
    process.kill(-engine.pid, 0);
    return false;
  } catch (error) {
    return isNodeError(error) && error.code === "ESRCH";
  }
}

/**
 * The engine does not use stdin. Put Node's duplex IPC channel there so the
 * supervisor passes it straight through on both OSes, leaving fd 3 private
 * to the supervisor. No engine messages pass through a parser in the wrapper.
 */
export function superviseEngine(
  supervisor: string,
  entry: URL,
  execArgv: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!isAbsolute(supervisor)) throw new Error("The process supervisor must be absolute");
  const child = spawn(
    supervisor,
    ["--report-tree", "--", process.execPath, ...execArgv, fileURLToPath(entry)],
    {
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ipc", "ignore", "ignore", "pipe"],
      serialization: "json",
    },
  );
  const control = child.stdio[3] as Duplex;
  const target = Promise.withResolvers<{ readonly pid: number; readonly tree?: string }>();
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let report = "";
  control.on("error", () => control.destroy());
  control.setEncoding("utf8");
  control.on("data", (chunk: string) => {
    report += chunk;
    const [, pid, tree] = /^target-started (\d+)(?: (\S+))?\n/u.exec(report) ?? [];
    if (pid) target.resolve({ pid: Number(pid), ...(tree ? { tree } : {}) });
  });
  return {
    child,
    closed,
    /** The engine it started, and on Windows what tells its tree from any other. */
    target: target.promise,
    killed: () => /^target-signalled 9$/mu.test(report),
    drained: (code: number | null) =>
      process.platform === "win32"
        ? windowsSupervisorDrained(code)
        : /^tree-drained$/mu.test(report),
    async force() {
      // Closing the control channel also requests force if the write fails.
      if (child.exitCode === null && child.signalCode === null)
        await writeProcessControl(control, "force").catch(() => control.destroy());
      await closed;
    },
  };
}
