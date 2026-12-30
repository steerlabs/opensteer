import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("home-images.sh", import.meta.url));
const root = fileURLToPath(new URL("../..", import.meta.url));
const version = "0.2.160";
const sha = "a".repeat(40);
const runnerFile = "opensteer-runner-linux-amd64.tar.gz";
const names = ["host", "gateway", "channel-runtime"];
const browsers = ["browser-runtime", "browser-egress"];
const digest = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const image = (name) => `ghcr.io/steerlabs/opensteer-home-${name}:${version}@${digest(name)}`;
const images = Object.fromEntries(names.map((name) => [name, image(name)]));
const ownBrowser = Object.fromEntries(browsers.map((name) => [name, image(name)]));

/** Runs the script where docker, skopeo, curl and gh are stand-ins that write down what they were asked. */
function run(
  t,
  args,
  { release, env = {}, readable = () => true, part, archive = [...names, ...browsers] } = {},
) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "opensteer-home-images-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "bin"));
  if (part) {
    mkdirSync(path.join(dir, "out/home"), { recursive: true });
    mkdirSync(path.join(dir, "out/images"));
    writeFileSync(path.join(dir, "out/home/home.json"), JSON.stringify(part));
    writeFileSync(path.join(dir, "out/home/opensteer-home.sh"), "installer");
    [...names, ...browsers].forEach((name, index) =>
      writeFileSync(path.join(dir, "out/images", `${name}.tar`), archive[index]),
    );
  }
  if (release) writeFileSync(path.join(dir, "release.json"), JSON.stringify(release));
  writeFileSync(path.join(dir, "opensteer-home.sh"), "installer");
  writeFileSync(path.join(dir, runnerFile), "runner");
  const stand = (name, body) =>
    writeFileSync(
      path.join(dir, "bin", name),
      `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >> "${dir}/calls"\n${body}\n`,
      { mode: 0o755 },
    );
  writeFileSync(path.join(dir, "release.json.sigstore.json"), "proof");
  stand("pnpm", 'exit "${BAD_PROOF:-0}"');
  // bake writes each archive where its output says, with its target's name inside.
  stand(
    "docker",
    `for a in "$@"; do case $a in *.output=*) f=\${a##*dest=}; n=\${f##*/}; printf %s "\${n%.tar}" > "$f" ;; esac; done`,
  );
  stand(
    "skopeo",
    `case $1 in inspect) f=\${!#}; echo "sha256:$(shasum -a 256 "\${f#oci-archive:}" | cut -d' ' -f1)" ;; login) cat > /dev/null ;; esac`,
  );
  stand(
    "curl",
    `for a in "$@"; do case $a in
      *release.json) cp "${dir}/release.json" "\${@: -2:1}"; exit ;;
      *token\\?*) echo '{"token":"anonymous"}'; exit ;;
      */manifests/*) n=\${a#*opensteer-home-}; case \${n%%/*} in ${
        [...names, ...browsers].filter(readable).join("|") || "none"
      }) printf %s "\${n%%/*}"; exit ;; esac; exit 22 ;;
    esac; done`,
  );
  stand(
    "gh",
    `while (($#)); do case $1 in --pattern) p=$2 ;; --dir) d=$2 ;; esac; shift; done; cp "${dir}/$p" "$d/$p"`,
  );
  const out = path.join(dir, "out");
  const result = spawnSync("bash", [script, ...args.map((arg) => arg.replace("OUT", out))], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      VERSION: version,
      SHA: sha,
      ...env,
    },
  });
  const calls = existsSync(path.join(dir, "calls"))
    ? readFileSync(path.join(dir, "calls"), "utf8")
    : "";
  const partFile = path.join(out, "home", "home.json");
  return {
    ...result,
    calls,
    out,
    home: existsSync(partFile) ? JSON.parse(readFileSync(partFile, "utf8")) : undefined,
  };
}
const published = (change = {}) => ({
  tag: `v${version}-insider`,
  version,
  sourceSha: sha,
  home: { images },
  assets: { "opensteer-home.sh": digest("installer").slice(7) },
  ...change,
});
const publishEnv = {
  TAG: `home-v${version}`,
  GITHUB_ACTOR: "actor",
  GH_TOKEN: "secret-token",
};

test("build names each image by version and digest, packs the installer and pushes nothing", (t) => {
  const { status, stderr, calls, out, home } = run(t, ["build", "OUT"]);
  assert.equal(status, 0, stderr);
  const source = (file) => readFileSync(path.join(root, file), "utf8");
  // What it takes to bring this Home back from a copy, as this very source has it.
  const [, database] = /restoreReadThrough = "(\d{4}_\w+)"/u.exec(
    source("packages/database/src/deployment-adoption.ts"),
  );
  const [postgres] = /postgres:\S+@sha256:[0-9a-f]{64}/u.exec(source("deploy/home/compose.yaml"));
  assert.deepEqual(home, {
    version,
    sourceSha: sha,
    images,
    restore: { database, postgres },
    ownBrowser,
    installerSha256: createHash("sha256")
      .update(readFileSync(path.join(out, "home", "opensteer-home.sh")))
      .digest("hex"),
  });
  assert.match(
    calls,
    /home-host home-gateway home-channel-runtime home-browser-runtime home-browser-egress$/mu,
  );
  assert.doesNotMatch(calls, /runner|login|push|copy/u);
  assert.match(
    execFileSync("tail", ["-n", "1", path.join(out, "home", "opensteer-home.sh")], {
      encoding: "utf8",
    }),
    /install\.sh/u,
  );
});

const part = {
  version,
  sourceSha: sha,
  installerSha256: digest("installer").slice(7),
  images,
  ownBrowser,
  restore: { database: "0001_start", postgres: `postgres:18@${digest("pg")}` },
  guard: "passed",
};
test("stage pushes this build's OCI files and produces only the Home list for signing", (t) => {
  for (const guard of ["passed", "migration", "startup", "data", "gateway"]) {
    const { status, stderr, calls, out } = run(t, ["stage", "OUT"], {
      part: { ...part, guard },
      env: publishEnv,
    });
    assert.equal(status, 0, stderr);
    const list = JSON.parse(readFileSync(path.join(out, "home/release.json")));
    assert.deepEqual(
      list,
      published({
        channel: "beta",
        tag: publishEnv.TAG,
        home: {
          images,
          restore: part.restore,
          guard,
          ...(guard === "passed" ? { ownBrowser } : {}),
        },
      }),
    );
    if (guard !== "passed") {
      assert.doesNotMatch(calls, /login|copy|curl/u);
      continue;
    }
    for (const name of [...names, ...browsers])
      assert.ok(
        calls.includes(`${name}.tar docker://ghcr.io/steerlabs/opensteer-home-${name}:${version}`),
      );
    assert.match(calls, /--preserve-digests/);
    assert.match(calls, /https:\/\/ghcr.io\/token/);
    assert.doesNotMatch(calls, /secret-token|^gh /mu);
  }
});
test("an inconclusive trial cannot stage images or a list for signing", (t) => {
  for (const guard of ["images", "setup", "timeout", "unknown"]) {
    const { status, calls, out } = run(t, ["stage", "OUT"], {
      part: { ...part, guard },
      env: publishEnv,
    });
    assert.notEqual(status, 0, guard);
    assert.equal(existsSync(path.join(out, "home/release.json")), false);
    assert.doesNotMatch(calls, /login|copy|curl/u);
  }
});

test("only a successful trial offers the Runner to the cloud and desktop", (t) => {
  const runner = { sha256: digest("runner").slice(7) };
  for (const guard of ["migration", "passed"]) {
    const staged = run(t, ["stage", "OUT"], {
      part: { ...part, guard, runner },
      env: publishEnv,
    });
    assert.equal(staged.status, 0, staged.stderr);
    const release = JSON.parse(readFileSync(path.join(staged.out, "home/release.json")));
    if (guard !== "passed") {
      assert.equal(release.home.runner, undefined);
      assert.equal(release.assets[runnerFile], undefined);
      continue;
    }
    assert.deepEqual(release.home.runner, runner);
    assert.equal(release.assets[runnerFile], runner.sha256);
    const env = { INSIDER_TAG: publishEnv.TAG };
    const taken = run(t, ["promote", "OUT"], { release, env });
    assert.equal(taken.status, 0, taken.stderr);
    assert.equal(readFileSync(path.join(taken.out, "home", runnerFile), "utf8"), "runner");
    release.assets[runnerFile] = digest("other").slice(7);
    assert.notEqual(run(t, ["promote", "OUT"], { release, env }).status, 0);
  }
});
test("stage checks identity and every archive before logging in", (t) => {
  for (const change of [
    { part: { ...part, guard: undefined } },
    { part: { ...part, sourceSha: "b".repeat(40) } },
    { part: { ...part, version: "9.9.9" } },
    { part: { ...part, installerSha256: "c".repeat(64) } },
    { archive: ["host", "gateway", "other", ...browsers] },
    { archive: [...names, "other", "browser-egress"] },
    { env: { ...publishEnv, TAG: "v1.2.3-insider" } },
  ]) {
    const { status, calls } = run(t, ["stage", "OUT"], { part, env: publishEnv, ...change });
    assert.notEqual(status, 0);
    assert.doesNotMatch(calls, /login|copy/u);
  }
});
test("stage fails when nobody can fetch an image without a login", (t) => {
  const readable = (name) => name !== "gateway";
  const { status, stderr } = run(t, ["stage", "OUT"], { part, env: publishEnv, readable });
  assert.notEqual(status, 0);
  assert.match(stderr, /without a login/u);
});
test("a browser image nobody can fetch leaves the Home's release as it was, without a browser", (t) => {
  const readable = (name) => name !== "browser-egress";
  const { status, stderr, stdout, out } = run(t, ["stage", "OUT"], {
    part,
    env: publishEnv,
    readable,
  });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /::warning::Nobody can fetch opensteer-home-browser-egress/u);
  assert.deepEqual(JSON.parse(readFileSync(path.join(out, "home/release.json"))).home, {
    images,
    restore: part.restore,
    guard: "passed",
  });
});

test("a Stable takes its insider's images and installer, and none when the insider has none", (t) => {
  const env = { INSIDER_TAG: `v${version}-insider` };
  const taken = run(t, ["promote", "OUT"], { release: published(), env });
  assert.equal(taken.status, 0, taken.stderr);
  assert.deepEqual(taken.home, {
    version,
    sourceSha: sha,
    images,
    installerSha256: digest("installer").slice(7),
  });
  assert.doesNotMatch(taken.calls, /docker|skopeo/u);
  const missing = run(t, ["promote", "OUT"], { release: published(), env, readable: () => false });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /nobody can fetch/u);
  assert.equal(missing.home, undefined);
  const none = run(t, ["promote", "OUT"], { release: published({ home: undefined }), env });
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.home, undefined);
  for (const change of [
    { sourceSha: "b".repeat(40) },
    { assets: { "opensteer-home.sh": "0".repeat(64) } },
  ]) {
    const refused = run(t, ["promote", "OUT"], { release: published(change), env });
    assert.notEqual(refused.status, 0);
    assert.equal(refused.home, undefined);
  }
});

test("a desktop Beta takes only the same Home after proof and successful trial", (t) => {
  const env = { INSIDER_TAG: publishEnv.TAG };
  const list = published({
    tag: publishEnv.TAG,
    channel: "beta",
    home: { images, ownBrowser, guard: "passed" },
  });
  const taken = run(t, ["promote", "OUT"], { release: list, env });
  assert.equal(taken.status, 0, taken.stderr);
  assert.match(taken.calls, /check-release-proof/);
  assert.deepEqual(taken.home, {
    version,
    sourceSha: sha,
    images,
    installerSha256: part.installerSha256,
  });
  for (const change of [
    { env: { ...env, BAD_PROOF: "1" } },
    { release: { ...list, home: { images, guard: "startup" } } },
    { release: { ...list, home: { images } } },
    { release: { ...list, sourceSha: "b".repeat(40) } },
  ]) {
    const refused = run(t, ["promote", "OUT"], { release: list, env, ...change });
    assert.notEqual(refused.status, 0);
    assert.equal(refused.home, undefined);
  }
});
