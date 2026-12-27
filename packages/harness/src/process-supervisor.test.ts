import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectStreamText,
  killedSupervisedProcesses,
  runningSupervisedProcesses,
  spawnSupervised,
} from "./process-supervisor.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

function node(script: string, options: Partial<Parameters<typeof spawnSupervised>[0]> = {}) {
  return spawnSupervised({
    args: ["-e", script],
    cwd: tmpdir(),
    environment: {},
    executable: process.execPath,
    ...options,
  } as Parameters<typeof spawnSupervised>[0]);
}

function waitForProcessState(pid: number, state: "T" | "Z") {
  // Linux can finish reaping the other threads in less time than it takes
  // to start ps. Read the leader's state directly while that window is open.
  if (process.platform === "linux") {
    const file = `/proc/${String(pid)}/stat`;
    const start = performance.now();
    while (performance.now() - start < 100) {
      const stat = readFileSync(file, "utf8");
      if (stat[stat.lastIndexOf(")") + 2] === state) return;
    }
  }
  return vi.waitFor(() => {
    const status = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    expect(status.trimStart()[0]).toBe(state);
  });
}

describe("spawnSupervised", () => {
  it.skipIf(process.platform === "win32")(
    "reports a target a SIGKILL ended as 137 and keeps whose it was, as the kernel's kill for memory looks",
    async () => {
      const marker = `killed-${process.pid}-${Date.now()}`;
      const child = node('process.kill(process.pid, "SIGKILL")', {
        environment: { OPENSTEER_TEST_MARKER: marker },
      });
      await expect(child.exited).resolves.toMatchObject({ code: 137 });
      expect(
        killedSupervisedProcesses().some(
          ({ environment }) => environment.OPENSTEER_TEST_MARKER === marker,
        ),
      ).toBe(true);
      // An ordinary failure is not a kill.
      const failed = node("process.exit(3)", {
        environment: { OPENSTEER_TEST_MARKER: `${marker}-3` },
      });
      await expect(failed.exited).resolves.toMatchObject({ code: 3 });
      expect(
        killedSupervisedProcesses().some(
          ({ environment }) => environment.OPENSTEER_TEST_MARKER === `${marker}-3`,
        ),
      ).toBe(false);
    },
  );

  describe.skipIf(process.platform === "win32")("a SIGKILL the supervisor did not send", () => {
    const recorded = (marker: string) =>
      killedSupervisedProcesses().some(
        ({ environment }) => environment.OPENSTEER_TEST_MARKER === marker,
      );
    const ready = async (child: ReturnType<typeof node>) => {
      for await (const chunk of child.stdout) if (String(chunk).includes("ready")) return;
    };

    it("is kept for a target that a SIGKILL nobody sent ended while the parent was stopping it", async () => {
      // As the kernel's kill for memory does while a Run is stopping.
      const marker = `while-stopping-${process.pid}-${Date.now()}`;
      const child = node(
        'process.on("SIGTERM", () => process.kill(process.pid, "SIGKILL")); console.log("ready"); setInterval(() => {}, 1000)',
        { environment: { OPENSTEER_TEST_MARKER: marker } },
      );
      await ready(child);
      await child.terminate(5_000);
      await expect(child.exited).resolves.toMatchObject({ code: 137 });
      expect(recorded(marker)).toBe(true);
    });

    it("is not kept for a target the supervisor itself forced", async () => {
      const marker = `forced-${process.pid}-${Date.now()}`;
      const child = node(
        'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)',
        { environment: { OPENSTEER_TEST_MARKER: marker } },
      );
      await ready(child);
      await child.terminate(100);
      await expect(child.exited).resolves.toMatchObject({ code: 137 });
      expect(recorded(marker)).toBe(false);
    });

    it("is not kept for a target that exited 137 by itself", async () => {
      const marker = `exited-${process.pid}-${Date.now()}`;
      const child = node("process.exit(137)", { environment: { OPENSTEER_TEST_MARKER: marker } });
      await expect(child.exited).resolves.toMatchObject({ code: 137 });
      expect(recorded(marker)).toBe(false);
    });
  });

  // Sol's sequence (X2): the kernel kills the target while its supervisor cannot run; a force
  // queued for an already dead target must not count as what ended it.
  it.skipIf(process.platform === "win32").each(Array.from({ length: 50 }, (_, run) => run))(
    "reports a target the kernel killed while a force for it was queued, as its own end (run %i)",
    async (run) => {
      const marker = `zombie-${process.pid}-${run}-${Date.now()}`;
      const child = node("console.log(process.pid); setInterval(() => {}, 1000)", {
        environment: { OPENSTEER_TEST_MARKER: marker },
        output: "raw",
      });
      const supervisorPid = child.child.pid!;
      let printed = "";
      for await (const chunk of child.stdout) {
        printed += chunk.toString("utf8");
        if (printed.includes("\n")) break;
      }
      const targetPid = Number(printed.trim());
      process.kill(supervisorPid, "SIGSTOP");
      try {
        // SIGSTOP is asynchronous. The supervisor must be stopped before the
        // target exits or it can reap the target before we observe it.
        await waitForProcessState(supervisorPid, "T");
        process.kill(targetPid, "SIGKILL");
        await waitForProcessState(targetPid, "Z");
        runningSupervisedProcesses()
          .find(({ pid }) => pid === supervisorPid)
          ?.control("force");
      } finally {
        process.kill(supervisorPid, "SIGCONT");
      }
      await expect(child.exited).resolves.toMatchObject({ code: 137 });
      expect(
        killedSupervisedProcesses().some(
          ({ environment }) => environment.OPENSTEER_TEST_MARKER === marker,
        ),
      ).toBe(true);
    },
  );

  // The same sequence with the step that lost run 16 of hosted CI held open. On Linux a killed
  // target's leader reads as a zombie (`ps` shows Z) while its other threads are still dying, and
  // waitid reports nothing until the last of them has gone. Those threads are kept dying here (one
  // CPU, the idle class, a busy loop on that CPU) while the force reaches the supervisor.
  it.runIf(process.platform === "linux").each(Array.from({ length: 3 }, (_, run) => run))(
    "reports a target the kernel killed whose other threads were still dying when a force for it was queued (run %i)",
    async (run) => {
      // On a busy machine the threads can get their turn before the look. That run was the sequence
      // above, held to the same end, and a fresh target tries again.
      let stillDying = false;
      for (let attempt = 0; attempt < 10 && !stillDying; attempt += 1) {
        const marker = `dying-${process.pid}-${run}-${attempt}-${Date.now()}`;
        const child = node("console.log(process.pid); setInterval(() => {}, 1000)", {
          environment: { OPENSTEER_TEST_MARKER: marker },
          output: "raw",
        });
        const supervisorPid = child.child.pid!;
        let printed = "";
        for await (const chunk of child.stdout) {
          printed += chunk.toString("utf8");
          if (printed.includes("\n")) break;
        }
        const targetPid = Number(printed.trim());
        const threads = () =>
          readdirSync(`/proc/${String(targetPid)}/task`).filter((id) => id !== String(targetPid));
        const held = threads();
        expect(held.length).toBeGreaterThan(0);
        for (const thread of held) {
          execFileSync("taskset", ["-pc", "0", thread], { stdio: "ignore" });
          execFileSync("chrt", ["--idle", "-p", "0", thread], { stdio: "ignore" });
        }
        const busy = spawn(
          "taskset",
          ["-c", "0", process.execPath, "-e", 'console.log("busy"); for (;;) {}'],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        try {
          // The loop holds the CPU before the kill, or the threads die at once on an idle one.
          for await (const chunk of busy.stdout) if (String(chunk).includes("busy")) break;
          process.kill(supervisorPid, "SIGSTOP");
          try {
            await waitForProcessState(supervisorPid, "T");
            process.kill(targetPid, "SIGKILL");
            await waitForProcessState(targetPid, "Z");
            stillDying = threads().length > 0;
            runningSupervisedProcesses()
              .find(({ pid }) => pid === supervisorPid)
              ?.control("force");
          } finally {
            process.kill(supervisorPid, "SIGCONT");
          }
          await expect(child.exited).resolves.toMatchObject({ code: 137 });
        } finally {
          if (busy.pid !== undefined) process.kill(busy.pid, "SIGKILL");
        }
        expect(
          killedSupervisedProcesses().some(
            ({ environment }) => environment.OPENSTEER_TEST_MARKER === marker,
          ),
        ).toBe(true);
      }
      // The window was held: when the force was queued, the target had not wholly ended.
      expect(stillDying).toBe(true);
    },
  );

  it("refuses to start anything without the native supervisor", () => {
    vi.stubEnv(processSupervisorExecutableVariable, undefined);
    expect(() => node("")).toThrow(processSupervisorExecutableVariable);
  });

  it.skipIf(process.platform === "win32")(
    "finds a bare command on the child's own PATH",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "opensteer-supervised-path-"));
      roots.push(root);
      await writeFile(join(root, "tool"), `#!/bin/sh\nprintf '%s|' "$@"\n`);
      await chmod(join(root, "tool"), 0o755);
      const child = spawnSupervised({
        args: ["a b", ""],
        cwd: root,
        environment: { PATH: root },
        executable: "tool",
      });
      const output = collectStreamText(child.stdout);
      await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
      await expect(output).resolves.toBe("a b||");
    },
  );

  it.skipIf(process.platform === "win32")(
    "tells whoever waits that the start failed, and does not end this process with it",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "opensteer-supervised-start-"));
      roots.push(root);
      // Like a computer that has no room for one more process: spawn fails after it returned.
      const supervisorExecutable = join(root, "supervisor");
      await writeFile(supervisorExecutable, "", { mode: 0o600 });
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const child = node("", { supervisorExecutable });
        await once(child.child, "error");
        // Node names an unhandled rejection once the turn it happened in is over.
        await setImmediate();
        expect(unhandled).not.toHaveBeenCalled();
        await expect(child.exited).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    },
  );

  it("reports a command missing from the child's PATH as ENOENT", () => {
    expect(() =>
      spawnSupervised({
        args: [],
        cwd: tmpdir(),
        environment: { PATH: tmpdir() },
        executable: "opensteer-no-such-command",
      }),
    ).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });

  it("gives a child closed stdin end-of-file at once", async () => {
    const child = node("process.stdin.resume().on('end', () => process.exit(7))", {
      stdin: "closed",
    });
    await expect(child.exited).resolves.toEqual({ code: 7, signal: null });
  });

  it("yields every byte of raw output, past the bounded default", async () => {
    const bytes = 3 * 1_048_576;
    const child = node(`process.stdout.write(Buffer.alloc(${bytes}, 97))`, { output: "raw" });
    const output = collectStreamText(child.stdout);
    await child.exited;
    expect((await output).length).toBe(bytes);
  });
});
