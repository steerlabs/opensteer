import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { sendUtilityProcessMessage } from "./runner-utility-process-ipc.test-support.js";

describe("sendUtilityProcessMessage", () => {
  it("treats posting to an exited forked child as a no-op instead of emitting EPIPE", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "runner-ipc-"));
    try {
      const worker = path.join(directory, "exit-worker.mjs");
      writeFileSync(worker, "process.exit(0);\n");
      const child = fork(
        path.resolve("tests/runner-utility-process.test-support.ts"),
        [pathToFileURL(worker).href],
        { execArgv: [], silent: true },
      );
      expect(await once(child, "exit")).toEqual([0, null]);
      const errors: Error[] = [];
      child.on("error", (error) => errors.push(error));
      expect(() => sendUtilityProcessMessage(child, { type: "runner.worker.stop" })).not.toThrow();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(errors).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("absorbs EPIPE callback errors while still surfacing non-IPC failures", () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(() =>
      sendUtilityProcessMessage(
        {
          connected: true,
          send: (_message, callback) => {
            callback?.(epipe);
            return false;
          },
        },
        { type: "runner.worker.wake" },
      ),
    ).not.toThrow();

    const other = Object.assign(new Error("serialization failed"), { code: "ERR_OTHER" });
    expect(() =>
      sendUtilityProcessMessage(
        {
          connected: true,
          send: (_message, callback) => {
            callback?.(other);
            return false;
          },
        },
        { type: "runner.worker.wake" },
      ),
    ).toThrow("serialization failed");
  });
});
