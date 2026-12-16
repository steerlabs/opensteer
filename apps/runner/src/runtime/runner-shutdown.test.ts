import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  confirmRunnerShutdown,
  executionScopeVariable,
  ExecutionContainment,
} from "./execution-containment.js";

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "proves detached engine and shell groups that ignored SIGTERM are gone",
  async () => {
    const bootId = `rbt_${randomUUID()}`;
    const dataDirectory = join(tmpdir(), `runner-proof-${randomUUID()}`);
    const containment = new ExecutionContainment({ bootId, dataDirectory });
    // The test owns both stdin pipes. Their closure must also retire these
    // detached children if the test process dies before it reaches finally.
    const engine = spawn(
      process.execPath,
      [
        "-e",
        'process.on("SIGTERM", () => {}); process.stdin.resume(); process.stdout.write("ready");',
      ],
      {
        detached: true,
        env: { ...process.env, [executionScopeVariable]: containment.scope("test-engine") },
      },
    );
    const shell = spawn("/bin/sh", ["-c", "trap '' TERM; printf ready; IFS= read -r line"], {
      detached: true,
      env: { ...process.env, [executionScopeVariable]: containment.scope("test-shell") },
    });
    const children = [engine, shell];
    const exits = children.map((child) => once(child, "exit"));
    try {
      await Promise.all(
        children.map((child, index) =>
          Promise.race([
            once(child.stdout, "data"),
            exits[index]!.then(() => {
              throw new Error("Fixture exited before installing its signal handler");
            }),
          ]),
        ),
      );
      const processIdentities = await containment.note("test-shell", [shell.pid!]);
      expect(processIdentities).toEqual([expect.stringMatching(new RegExp(`^${shell.pid}@`))]);
      await expect(
        confirmRunnerShutdown(
          dataDirectory,
          { bootId, processIdentities: [...processIdentities] },
          { terminationGraceMs: 100 },
        ),
      ).resolves.toBe(true);
      for (const child of children) expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
      expect(await Promise.all(exits)).toEqual([
        [null, "SIGKILL"],
        [null, "SIGKILL"],
      ]);
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      await Promise.all(exits);
    }
  },
);

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "confirms shutdown without a proof only when the runner never started and earlier boots are clean",
  async () => {
    const dataDirectory = join(tmpdir(), `runner-never-started-${randomUUID()}`);
    await expect(confirmRunnerShutdown(dataDirectory, undefined)).resolves.toBe(false);
    await expect(
      confirmRunnerShutdown(dataDirectory, undefined, { neverStarted: true }),
    ).resolves.toBe(true);
  },
);
