import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("home-guard.sh", import.meta.url));

test("only a finished trial can put passed in the list to sign, even on a rerun", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "home-trial-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "home"));
  const list = join(dir, "home/home.json");
  // Stand in for the privileged Linux trial and its deadline. Never run sudo.
  writeFileSync(
    join(dir, "sudo"),
    `#!/usr/bin/env bash
set -eu
shift
if [[ $1 == rm ]]; then exec "$@"; fi
[[ $1 == timeout ]]
for work; do :; done
echo startup > "$work/step"
if [[ $COMPLETE == yes ]]; then touch "$work/passed"; fi
exit "$STATUS"
`,
    { mode: 0o755 },
  );
  for (const [status, complete, expected] of [
    [0, "yes", "passed"],
    [0, "no", "startup"],
    [1, "yes", "startup"],
    [124, "yes", "timeout"],
    [137, "no", "timeout"],
  ]) {
    writeFileSync(list, JSON.stringify({ version: "1.2.3", guard: "passed" }));
    execFileSync("bash", [guard, dir], {
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        TMPDIR: dir,
        STATUS: String(status),
        COMPLETE: complete,
      },
    });
    assert.deepEqual(JSON.parse(readFileSync(list, "utf8")), {
      version: "1.2.3",
      guard: expected,
    });
  }
});
