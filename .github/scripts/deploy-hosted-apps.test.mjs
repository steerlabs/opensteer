import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const script = new URL("./deploy-hosted-apps.sh", import.meta.url).pathname;
const repository = new URL("../../", import.meta.url).pathname;
const digest = (app) => `registry.fly.io/${app}@sha256:${createDigest(app)}`;
function createDigest(app) {
  return Buffer.from(app.padEnd(32, "-")).toString("hex").slice(0, 64);
}

/**
 * A real git history holding the real deploy/hosted-apps configs, and fake flyctl, docker, curl and
 * sleep that record what the deploy did. `answers` maps a URL to what it returns.
 */
function fixture({ answers = {}, live } = {}) {
  // live: which of the two commits app publishing already runs, if any.
  const root = mkdtempSync(path.join(tmpdir(), "deploy-hosted-apps-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Deploy Test");
  git("config", "user.email", "deploy@opensteer.invalid");
  git("config", "commit.gpgsign", "false");
  cpSync(path.join(repository, "deploy/hosted-apps"), path.join(root, "deploy/hosted-apps"), {
    recursive: true,
  });
  mkdirSync(path.join(root, "scripts"));
  cpSync(
    path.join(repository, "scripts/release-version.cjs"),
    path.join(root, "scripts/release-version.cjs"),
  );
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.1.998" }));
  const commit = (message) => {
    writeFileSync(path.join(root, "note"), message);
    git("add", ".");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const older = commit("older");
  const newer = commit("newer");
  // A clean Git diff can still include generated or private files in Docker's build context.
  writeFileSync(path.join(root, "untracked.txt"), "outside the release");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const fake = (name, body) =>
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  const liveRevision = { older, newer }[live];
  writeFileSync(
    path.join(root, "live"),
    liveRevision ? JSON.stringify({ env: { OPENSTEER_SOURCE_REVISION: liveRevision } }) : "",
  );
  writeFileSync(
    path.join(root, "answers.json"),
    JSON.stringify({
      "https://publish.opensteerapp.com/healthz": '{"ok":true,"role":"publisher"}',
      "https://opensteer-apps-edge.fly.dev/healthz": '{"ok":true,"role":"edge"}',
      "https://release-check.opensteerapp.com/": "404 fly-request-id-1",
      ...answers,
    }),
  );
  fake(
    "flyctl",
    `echo "flyctl $* token=$FLY_API_TOKEN" >> "$FAKE_DIR/calls"
if [[ "$1 $2" == "auth docker" && "$FAKE_FAILURE" == "auth" ]]; then exit 6; fi
case "$1 $2" in
  "ips list") if [[ "$FAKE_FAILURE" == "ips" ]]; then exit 1; fi; echo "$FAKE_IPS" ;;
  "config show") if [[ -s "$FAKE_DIR/live" ]]; then cat "$FAKE_DIR/live"; else exit 1; fi ;;
esac`,
  );
  fake(
    "docker",
    `echo "docker $*" >> "$FAKE_DIR/calls"
if [[ "$1" == "$FAKE_FAILURE" ]]; then exit 7; fi
if [[ "$1" == build ]]; then
  context="\${@: -1}"
  [[ ! -f "$context/untracked.txt" && -f "$context/deploy/hosted-apps/publisher.toml" ]]
  [[ $(jq -r .version "$context/package.json") == 0.1.999 ]]
  [[ $(jq -r .version "$FAKE_DIR/package.json") == 0.1.998 ]]
  [[ $(jq -r '.cliPluginsExtraDirs[0]' "$DOCKER_CONFIG/config.json") == /custom/cli-plugins ]]
  jq -e 'has("auths") | not' "$DOCKER_CONFIG/config.json" >/dev/null
fi
if [[ "$1 $2" == "image inspect" ]]; then
  tag="\${@: -1}"
  app="\${tag#registry.fly.io/}"; app="\${app%%:*}"
  node -e 'const a=process.argv[1];console.log("other.example/"+a+"@sha256:"+"0".repeat(64));console.log("registry.fly.io/"+a+"@sha256:"+Buffer.from(a.padEnd(32,"-")).toString("hex").slice(0,64))' "$app"
fi`,
  );
  fake(
    "curl",
    `url="\${@: -1}"
echo "curl $url" >> "$FAKE_DIR/calls"
node -e 'const a=require(process.env.FAKE_DIR+"/answers.json");const v=a[process.argv[1]];if(v===undefined)process.exit(7);process.stdout.write(v)' "$url"`,
  );
  fake("sleep", "");
  fake("pnpm", 'if [[ "$FAKE_FAILURE" == "preflight" ]]; then exit 1; fi');
  const dockerConfig = path.join(root, "docker-config");
  mkdirSync(dockerConfig);
  writeFileSync(
    path.join(dockerConfig, "config.json"),
    JSON.stringify({ cliPluginsExtraDirs: ["/custom/cli-plugins"], auths: {} }),
  );
  const run = (source, { env = {}, version = "0.1.999" } = {}) => {
    const result = spawnSync("bash", [script, source, version], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        HOSTED_APPS_BOOTSTRAP: "1",
        FLY_PUBLISHER_TOKEN: "publisher-token",
        FLY_EDGE_TOKEN: "edge-token",
        FLY_BUILDKIT_TOKEN: "",
        FAKE_IPS: "[]",
        FAKE_FAILURE: "",
        DOCKER_CONFIG: dockerConfig,
        ...env,
        FAKE_DIR: root,
        PATH: `${bin}:${process.env.PATH}`,
      },
    });
    const calls = existsSync(path.join(root, "calls"))
      ? readFileSync(path.join(root, "calls"), "utf8").trim().split("\n")
      : [];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  };
  return { root, older, newer, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("local preflight and deploy require a full BuildKit image digest before provider calls", () => {
  const f = fixture();
  try {
    const config = path.join(f.root, "deploy/hosted-apps/buildkit.toml");
    const pinned = readFileSync(config, "utf8");
    const check = f.run("--preflight", { env: { FLY_BUILDKIT_TOKEN: "builder-token" } });
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(check.calls, []);
    for (const suffix of ["", "@sha256:deadbeef", "@sha256:" + "x".repeat(64)]) {
      writeFileSync(config, pinned.replace(/@sha256:[a-f0-9]{64}/, suffix));
      for (const source of ["--preflight", f.newer]) {
        const result = f.run(source);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /pin its image by SHA-256 digest/);
        assert.deepEqual(result.calls, []);
      }
    }
  } finally {
    f.cleanup();
  }
});

test("only private Flycast IPs pass the optional BuildKit check", () => {
  const f = fixture();
  try {
    const env = { FLY_BUILDKIT_TOKEN: "builder-token" };
    const privateIp = { Type: "private_v6", Address: "fdaa:0:1234::3" };
    const lookup = "flyctl ips list --app opensteer-apps-buildkit --json token=builder-token";
    for (const response of [
      ...["shared_v4", "v4", "v6", "public", "unknown"].map((type) =>
        JSON.stringify([privateIp, { type }]),
      ),
      "null",
      "invalid",
      "[]",
      "[{}]",
      '[{"Type":"v4"}]\n[]',
    ]) {
      const result = f.run(f.newer, { env: { ...env, FAKE_IPS: response } });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /private-only Flycast/);
      assert.ok(result.calls.every((call) => call === lookup));
    }
    const failed = f.run(f.newer, { env: { ...env, FAKE_FAILURE: "ips" } });
    assert.notEqual(failed.status, 0);
    assert.ok(failed.calls.every((call) => call === lookup));
    const valid = f.run(f.newer, { env: { ...env, FAKE_IPS: JSON.stringify([privateIp]) } });
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.calls[0], lookup);
    assert.ok(valid.calls.some((call) => call.startsWith("flyctl deploy")));
  } finally {
    f.cleanup();
  }
});

test("rejects a mismatched version before any image build", () => {
  const f = fixture();
  try {
    const result = f.run(f.newer, { version: "0.1.998" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /differs from derived source version 0.1.999/);
    assert.equal(
      result.calls.some((call) => call.startsWith("docker")),
      false,
    );
  } finally {
    f.cleanup();
  }
});

test("a failed domain check stops before contacting Fly or Docker", () => {
  const f = fixture();
  try {
    const result = f.run(f.newer, { env: { FAKE_FAILURE: "preflight" } });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
  } finally {
    f.cleanup();
  }
});

for (const step of ["auth", "build", "push"]) {
  test("a failed " + step + " cannot deploy a cached image", () => {
    const f = fixture();
    try {
      const result = f.run(f.newer, { env: { FAKE_FAILURE: step } });
      assert.notEqual(result.status, 0);
      assert.equal(
        result.calls.some(
          (call) => call.startsWith("docker image inspect") || call.startsWith("flyctl deploy"),
        ),
        false,
      );
    } finally {
      f.cleanup();
    }
  });
}

test("ships the publisher then the edge, each by digest and each checked", () => {
  const f = fixture();
  try {
    const result = f.run(f.newer);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.calls.some((call) => call.startsWith("flyctl ips list")));
    const deploys = result.calls.filter((call) => call.startsWith("flyctl deploy"));
    assert.equal(deploys.length, 2);
    assert.match(deploys[0], /--config \S+\/deploy\/hosted-apps\/publisher\.toml/);
    assert.ok(deploys[0].includes(`--image ${digest("opensteer-apps-publisher")}`));
    assert.ok(deploys[0].includes(`OPENSTEER_SOURCE_REVISION=${f.newer}`));
    assert.ok(deploys[0].endsWith("token=publisher-token"));
    assert.match(deploys[1], /edge\.toml/);
    assert.ok(deploys[1].includes(`--image ${digest("opensteer-apps-edge")}`));
    assert.ok(deploys[1].endsWith("token=edge-token"));
    // Each image goes to its own app's registry with that app's token, built from this commit.
    const builds = result.calls.filter((call) => call.startsWith("docker build"));
    assert.equal(builds.length, 2);
    assert.match(builds[0], /--target hosted-apps-worker/);
    assert.match(builds[1], /--target hosted-apps /);
    const order = (prefix) => result.calls.findIndex((call) => call.startsWith(prefix));
    assert.ok(order("curl https://publish.opensteerapp.com/healthz") > order("flyctl deploy"));
    assert.ok(
      order("curl https://publish.opensteerapp.com/healthz") <
        result.calls.findIndex((call) => call.includes("edge.toml")),
    );
    assert.ok(result.calls.includes("curl https://release-check.opensteerapp.com/"));
  } finally {
    f.cleanup();
  }
});

test("stops before the edge when the publish address is not the publisher", () => {
  // What publish.opensteerapp.com answered while it still pointed at the Account.
  const f = fixture({ answers: { "https://publish.opensteerapp.com/healthz": '{"ok":true}' } });
  try {
    const result = f.run(f.newer);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /publisher at https:\/\/publish\.opensteerapp\.com did not answer/);
    assert.equal(
      result.calls.some((call) => call.includes("edge.toml")),
      false,
    );
  } finally {
    f.cleanup();
  }
});

test("fails when app addresses are not served by the edge", () => {
  const f = fixture({ answers: { "https://release-check.opensteerapp.com/": "404 " } });
  try {
    const result = f.run(f.newer);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /edge at https:\/\/release-check\.opensteerapp\.com did not answer/,
    );
  } finally {
    f.cleanup();
  }
});

test("never rolls app publishing back to an older commit, and moves it forward", () => {
  const f = fixture({ live: "newer" });
  try {
    const result = f.run(f.older);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /leaving it/);
    assert.equal(
      result.calls.some((call) => call.startsWith("flyctl deploy")),
      false,
    );
    assert.equal(
      result.calls.some((call) => call.startsWith("docker build")),
      false,
    );
  } finally {
    f.cleanup();
  }
  const forward = fixture({ live: "older" });
  try {
    const result = forward.run(forward.newer);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.calls.filter((call) => call.startsWith("flyctl deploy")).length, 2);
  } finally {
    forward.cleanup();
  }
});

test("refuses to start without every app's deploy token", () => {
  const f = fixture();
  try {
    const result = f.run(f.newer, { env: { FLY_EDGE_TOKEN: "" } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FLY_EDGE_TOKEN is required/);
    assert.deepEqual(result.calls, []);
  } finally {
    f.cleanup();
  }
});

test("requires explicit bootstrap when the live release cannot be verified", () => {
  const f = fixture();
  try {
    const result = f.run(f.newer, { env: { HOSTED_APPS_BOOTSTRAP: "" } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot read live publisher configuration/);
    assert.equal(
      result.calls.some((call) => call.startsWith("docker")),
      false,
    );
    assert.equal(f.run(f.older).status, 1);
  } finally {
    f.cleanup();
  }
});
