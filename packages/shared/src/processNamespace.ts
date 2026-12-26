import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";

/**
 * Where this process's number means one process: this boot of this computer, and on Linux this
 * container. A number recorded under the same namespace that no process has now belongs to a
 * dead one; under another it says nothing. Null where the platform cannot tell.
 */
export async function processNamespace(): Promise<string | null> {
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
  } catch {
    return null;
  }
  return null;
}
