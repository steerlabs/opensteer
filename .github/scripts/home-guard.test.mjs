import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
echo "$STEP" > "$work/step"
if [[ $COMPLETE == yes ]]; then touch "$work/passed"; fi
exit "$STATUS"
`,
    { mode: 0o755 },
  );
  for (const [step, status, complete, expected] of [
    ["data", 0, "yes", "passed"],
    ["startup", 0, "no", "startup"],
    ["migration", 1, "no", "migration"],
    ["startup", 1, "yes", "startup"],
    ["data", 1, "no", "data"],
    ["gateway", 1, "no", "gateway"],
    ["images", 1, "no", null],
    ["setup", 1, "no", null],
    ["migration", 124, "yes", null],
    ["startup", 137, "no", null],
  ]) {
    writeFileSync(list, JSON.stringify({ version: "1.2.3", guard: "passed" }));
    const trial = spawnSync("bash", [guard, dir], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        TMPDIR: dir,
        STEP: step,
        STATUS: String(status),
        COMPLETE: complete,
      },
    });
    const result = JSON.parse(readFileSync(list, "utf8"));
    if (expected === null) {
      assert.notEqual(trial.status, 0, step);
      assert.equal(result.guard, undefined);
      assert.ok(trial.stderr.includes(step), trial.stderr);
      if (status > 1) assert.match(trial.stderr, /timeout/);
    } else {
      assert.equal(trial.status, 0, trial.stderr);
      assert.equal(result.guard, expected);
    }
  }
});
