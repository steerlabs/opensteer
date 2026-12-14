// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopExitChildren.test.ts. See THIRD_PARTY_NOTICES.md.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  stopAppImageChildrenAtExit,
  stopChildProcessesBeforeExit,
  stopZygotesBeforeExit,
} from "./exit-children.js";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

function isRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !"ZX".includes(stat.charAt(stat.lastIndexOf(")") + 2));
  } catch {
    return false;
  }
}

/** A child whose argv reads as Chromium rewrites a helper's: one space-separated title. */
async function helper(title: string): Promise<number> {
  const child = spawn("sleep", ["60"], { argv0: title, stdio: "ignore" });
  children.push(child);
  await new Promise((resolve) => child.once("spawn", resolve));
  return child.pid!;
}

// /proc is Linux's: these run where an AppImage can.
describe.runIf(existsSync("/proc/self/task"))(
  "stopping children before an AppImage unmounts",
  () => {
    it("kills zygotes and leaves other helpers running", async () => {
      const zygote = await helper("/opt/Opensteer/opensteer --type=zygote --no-sandbox");
      const utility = await helper("/opt/Opensteer/opensteer --type=utility");
      stopZygotesBeforeExit(process.pid);
      expect(isRunning(zygote)).toBe(false);
      expect(isRunning(utility)).toBe(true);
    });

    it("leaves a settled quit's children to it, but never a zygote", async () => {
      const zygote = await helper("/opt/Opensteer/opensteer --type=zygote");
      const relaunched = await helper("/opt/Opensteer/opensteer");
      stopAppImageChildrenAtExit(process.pid, true);
      expect(isRunning(zygote)).toBe(false);
      expect(isRunning(relaunched)).toBe(true);
    });

    it("stops every child of a quit that did not settle, with SIGTERM when it is enough", async () => {
      const host = await helper("/opt/Opensteer/opensteer --type=utility");
      expect(stopChildProcessesBeforeExit(process.pid)).toEqual([]);
      expect(isRunning(host)).toBe(false);
    });
  },
);
