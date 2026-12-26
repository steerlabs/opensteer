import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const version = "0.2.262";
const source = "a".repeat(40);
const tag = `home-v${version}`;
function publish(
  t,
  {
    draft = false,
    published = false,
    wrong = false,
    corrupt = false,
    proof = true,
    installer = "installer",
    runner = false,
    ordinary = false,
    live = true,
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "publish-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => writeFileSync(join(dir, name), value, { mode: 0o755 });
  const assets = { "opensteer-home.sh": digest("installer") };
  if (runner) assets["opensteer-runner-linux-amd64.tar.gz"] = digest("archive");
  const list = JSON.stringify({ tag, version, channel: "beta", sourceSha: source, assets });
  const files = {
    "release.json": list,
    "release.json.sigstore.json": "signature",
    "opensteer-home.sh": installer,
  };
  if (runner) files["opensteer-runner-linux-amd64.tar.gz"] = "archive";
  for (const [name, data] of Object.entries(files)) write(name, data);
  write("calls", "");
  write("node", `#!/bin/bash\necho "$*" >> "$DIR/calls"\nexit ${live ? 0 : 1}\n`);
  write("pnpm", `#!/bin/bash\necho "$*" >> "$DIR/calls"\nexit ${proof ? 0 : 1}\n`);
  write(
    "gh",
    `#!/bin/bash
echo "$*" >> "$DIR/calls"
case "$1 $2" in
  "release view") ${draft || published ? "echo 123" : 'test -f "$DIR/created" && echo 123'} ;;
  "release create") touch "$DIR/created" ;;
  "release upload") touch "$DIR/uploaded" ;;
  "api repos/steerlabs/opensteer/releases/123")
    if [[ $* == *PATCH* ]]; then echo '{"immutable":true,"draft":false,"prerelease":true,"tag_name":"${tag}","target_commitish":"${source}"}'; exit; fi
    echo '${JSON.stringify({ draft: !published, prerelease: true, tag_name: tag, target_commitish: wrong ? "b".repeat(40) : source, assets: Object.entries(files).map(([name, data]) => ({ name, digest: "sha256:" + digest(corrupt ? "edited" : data) })) })}' ;;
  *) exit 2 ;;
esac
`,
  );
  const result = spawnSync("bash", [join(import.meta.dirname, "publish-home.sh"), dir], {
    encoding: "utf8",
    env: {
      PATH: dir + ":" + process.env.PATH,
      DIR: dir,
      ORDINARY: String(ordinary),
      LIST: digest(list),
      VERSION: version,
      SHA: source,
      TAG: tag,
    },
  });
  return { ...result, calls: readFileSync(join(dir, "calls"), "utf8") };
}
test("publication verifies this run's proof and every draft asset, including a Runner if present", (t) => {
  for (const draft of [false, true]) {
    const { status, stderr, calls } = publish(t, { draft, runner: draft });
    assert.equal(status, 0, stderr);
    assert.equal(calls.includes("release create"), !draft);
    assert.match(calls, /check-release-proof/);
    assert.match(calls, /release upload/);
    assert.match(calls, /PATCH/);
  }
});
test("a changed file, bad proof, wrong target or published tag never reaches the publication step", (t) => {
  for (const change of [
    { installer: "edit" },
    { proof: false },
    { draft: true, wrong: true },
    { draft: true, corrupt: true },
    { published: true },
  ]) {
    const { status, calls } = publish(t, change);
    assert.notEqual(status, 0);
    assert.doesNotMatch(calls, /PATCH/);
    if (!change.corrupt) assert.doesNotMatch(calls, /release upload/);
  }
});

test("a rollback after build holds either draft, even after an ordinary release", (t) => {
  for (const ordinary of [true, false]) {
    const held = publish(t, { ordinary, live: false });
    assert.notEqual(held.status, 0);
    assert.match(held.calls, /release upload[\s\S]*home-account.mjs/);
    assert.doesNotMatch(held.calls, /PATCH/);
  }
});
