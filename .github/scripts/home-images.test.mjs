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
const names = ["host", "gateway", "channel-runtime"];
const digest = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const image = (name) => `ghcr.io/steerlabs/opensteer-home-${name}:${version}@${digest(name)}`;
const images = Object.fromEntries(names.map((name) => [name, image(name)]));

/** Runs the script where docker, skopeo, curl and gh are stand-ins that write down what they were asked. */
function run(t, args, { release, env = {}, readable = true } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "opensteer-home-images-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "bin"));
  mkdirSync(path.join(dir, "in"));
  for (const name of names) writeFileSync(path.join(dir, "in", `${name}.tar`), name);
  if (release) writeFileSync(path.join(dir, "release.json"), JSON.stringify(release));
  writeFileSync(path.join(dir, "opensteer-home.sh"), "installer");
  const stand = (name, body) =>
    writeFileSync(
      path.join(dir, "bin", name),
      `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >> "${dir}/calls"\n${body}\n`,
      { mode: 0o755 },
    );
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
      */manifests/*) ${readable ? `n=\${a#*opensteer-home-}; printf %s "\${n%%/*}"` : "exit 22"}; exit ;;
    esac; done`,
  );
  stand(
    "gh",
    `while (($#)); do case $1 in --pattern) p=$2 ;; --dir) d=$2 ;; esac; shift; done; cp "${dir}/$p" "$d/$p"`,
  );
  const out = path.join(dir, "out");
  const result = spawnSync(
    "bash",
    [script, ...args.map((arg) => arg.replace("OUT", out).replace("IN", path.join(dir, "in")))],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
        HOME: dir,
        VERSION: version,
        SHA: sha,
        ...env,
      },
    },
  );
  const calls = existsSync(path.join(dir, "calls"))
    ? readFileSync(path.join(dir, "calls"), "utf8")
    : "";
  const part = path.join(out, "home", "home.json");
  return {
    ...result,
    calls,
    out,
    home: existsSync(part) ? JSON.parse(readFileSync(part, "utf8")) : undefined,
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
  TAG: `v${version}-insider`,
  GITHUB_ACTOR: "actor",
  GITHUB_TOKEN: "secret-token",
};

test("build names each image by version and digest, packs the installer and pushes nothing", (t) => {
  const { status, stderr, calls, out, home } = run(t, ["build", "OUT"]);
  assert.equal(status, 0, stderr);
  assert.deepEqual(home, {
    version,
    sourceSha: sha,
    images,
    installerSha256: createHash("sha256")
      .update(readFileSync(path.join(out, "home", "opensteer-home.sh")))
      .digest("hex"),
  });
  assert.match(calls, /home-host home-gateway home-channel-runtime$/mu);
  assert.doesNotMatch(calls, /runner|browser|login|push|copy/u);
  assert.match(
    execFileSync("tail", ["-n", "1", path.join(out, "home", "opensteer-home.sh")], {
      encoding: "utf8",
    }),
    /install\.sh/u,
  );
});

test("publish pushes exactly the images the published release names, then reads them without a login", (t) => {
  const { status, stderr, calls } = run(t, ["publish", "IN"], {
    release: published(),
    env: publishEnv,
  });
  assert.equal(status, 0, stderr);
  for (const name of names)
    assert.match(
      calls,
      new RegExp(
        `copy .*--preserve-digests .*${name}\\.tar docker://ghcr\\.io/steerlabs/opensteer-home-${name}:${version}$`,
        "mu",
      ),
    );
  assert.ok(
    calls.lastIndexOf("skopeo copy") < calls.indexOf("curl -fsS --retry 3 https://ghcr.io/token"),
  );
  assert.doesNotMatch(calls, /secret-token/u);
});

test("publish refuses another source or another image before it signs in", (t) => {
  for (const release of [
    published({ sourceSha: "b".repeat(40) }),
    published({ tag: "v9.9.9-insider" }),
    published({ home: undefined }),
    published({
      home: { images: { ...images, gateway: image("host").replace("home-host", "home-gateway") } },
    }),
  ]) {
    const { status, calls } = run(t, ["publish", "IN"], { release, env: publishEnv });
    assert.notEqual(status, 0);
    assert.doesNotMatch(calls, /login|copy/u);
  }
});

test("publish says so when nobody can fetch an image without a login", (t) => {
  const { status, stderr } = run(t, ["publish", "IN"], {
    release: published(),
    env: publishEnv,
    readable: false,
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /without a login/u);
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
