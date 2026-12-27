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
    dir = mkdtempSync(join(tmpdir(), "publish-home-")),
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
  const release = {
    draft: !published,
    prerelease: true,
    tag_name: tag,
    target_commitish: wrong ? "b".repeat(40) : source,
    assets: [],
  };
  if (draft || published) write("remote", JSON.stringify(release));
  // Keep the remote draft across attempts. --clobber replaces only names uploaded this time.
  write(
    "gh",
    `#!/bin/bash
set -euo pipefail
echo "$*" >> "$DIR/calls"
remote="$DIR/remote"
edit() {
  jq "$@" "$remote" > "$remote.new"
  mv "$remote.new" "$remote"
}
case "$1 $2" in
  "release view") test -f "$remote" && echo 123 ;;
  "release create") echo '${JSON.stringify(release)}' > "$remote" ;;
  "release upload")
    [[ $6 == --clobber ]]
    shift 6
    for file; do
      sum=$(shasum -a 256 "$file" | cut -d' ' -f1)
      edit --arg name "\${file##*/}" --arg digest "sha256:$sum" '
        .assets |= (map(select(.name != $name)) + [{id: ((map(.id) | max // 0) + 1), $name, $digest}])'
    done ;;
  "api repos/steerlabs/opensteer/releases/assets/"*)
    [[ $3 == --method && $4 == DELETE ]]
    edit --argjson id "\${2##*/}" '.assets |= map(select(.id != $id))' ;;
  "api repos/steerlabs/opensteer/releases/123")
    if [[ $* == *PATCH* ]]; then edit '.draft = false | .immutable = true'; fi
    jq '${corrupt ? '.assets[].digest = "edited"' : "."}' "$remote" ;;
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
  return { ...result, dir, calls: readFileSync(join(dir, "calls"), "utf8") };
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
    if (!change.corrupt) assert.doesNotMatch(calls, /release upload|DELETE/);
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

test("a retry without a Runner removes only the stale archive from its own draft", (t) => {
  const first = publish(t, { runner: true, live: false });
  assert.notEqual(first.status, 0);
  const assets = () => JSON.parse(readFileSync(join(first.dir, "remote"), "utf8")).assets;
  const stale = assets().find((asset) => asset.name === "opensteer-runner-linux-amd64.tar.gz");
  assert.ok(stale);
  const retry = publish(t, { dir: first.dir });
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.calls.match(/assets\/\d+ --method DELETE/g), [
    `assets/${stale.id} --method DELETE`,
  ]);
  assert.equal(assets().length, 3);
  assert.match(retry.calls, /PATCH/);
});

test("a retry cannot remove the Runner from a published release or a different source", (t) => {
  for (const published of [true, false]) {
    const first = publish(t, { runner: true, live: published });
    assert.equal(first.status === 0, published);
    const remote = join(first.dir, "remote");
    const release = JSON.parse(readFileSync(remote, "utf8"));
    assert.equal(release.draft, !published);
    if (!published) {
      release.target_commitish = "b".repeat(40);
      writeFileSync(remote, JSON.stringify(release));
    }
    const retry = publish(t, { dir: first.dir });
    assert.notEqual(retry.status, 0);
    assert.doesNotMatch(retry.calls, /DELETE|release upload|PATCH/);
    assert.deepEqual(JSON.parse(readFileSync(remote, "utf8")), release);
  }
});
