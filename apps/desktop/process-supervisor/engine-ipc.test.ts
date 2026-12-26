import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { superviseEngine } from "../../host/src/plugins/engine-process.js";

it.each(["stop", "force", "crash"])(
  "keeps Node IPC and drains the engine's worker on %s",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "engine ipc-"));
    const entry = join(root, "engine.mjs");
    await writeFile(
      entry,
      `
    import { spawn } from "node:child_process";
    const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    process.on("message", message => {
      if (message === "stop") process.exit(0);
      if (message === "crash") process.exit(17);
      process.send({ pid: process.pid, worker: worker.pid, message });
    });
  `,
    );
    const engine = superviseEngine(
      process.env[processSupervisorExecutableVariable]!,
      pathToFileURL(entry),
      [],
    );
    try {
      const reply = once(engine.child, "message");
      const message = { type: "init", content: "é".repeat(128 * 1024) };
      engine.child.send(message);
      const [result] = await reply;
      expect(result.pid).toBe((await engine.target).pid);
      expect(result.pid).not.toBe(engine.child.pid);
      expect(result.message).toEqual(message);
      if (mode === "force") await engine.force();
      else engine.child.send(mode);
      await engine.closed;
      expect(engine.drained(engine.child.exitCode)).toBe(true);
      expect(() => process.kill(result.pid, 0)).toThrow(/ESRCH/u);
      expect(() => process.kill(result.worker, 0)).toThrow(/ESRCH/u);
    } finally {
      await engine.force();
      await rm(root, { recursive: true, force: true });
    }
  },
);
