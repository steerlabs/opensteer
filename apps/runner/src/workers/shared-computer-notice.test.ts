import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sharedComputerNotice } from "./shared-computer-notice.js";

describe("sharedComputerNotice", () => {
  it("says how a heavy command waits its turn, and names a worker only where one can be had", () => {
    const alone = sharedComputerNotice(false);
    expect(alone).toContain("`flock -o /tmp/heavy <command>`");
    expect(alone).toContain("exit code 137");
    expect(alone).not.toContain("pcc run");
    expect(sharedComputerNotice(true)).toContain("`pcc run -- <command>`");
  });

  it.runIf(process.platform === "linux")(
    "the command it names keeps the exit code and is not held by a daemon left behind",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "heavy-"));
      try {
        const run = (script: string) =>
          spawnSync("flock", ["-o", join(directory, "heavy"), "sh", "-c", script], {
            stdio: "ignore",
            timeout: 5_000,
          }).status;
        expect(run("sleep 20 & exit 137")).toBe(137);
        expect(run("exit 0")).toBe(0);
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
    },
  );
});
