import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse, parseAllDocuments } from "yaml";

const root = path.resolve(import.meta.dirname, "../..");
const script = path.join(root, ".github/scripts/deploy-account.sh");
const source = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const version = "1.2.3";
const registry = "region-docker.pkg.dev/example-builds/release";
const image = registry + "/example-account@sha256:" + "a".repeat(64);
const config = {
  api: "workspace-v1",
  name: "example",
  revision: source,
  version,
  image,
  project: "example-account",
  sqlInstance: "example-account:region:cluster",
  runtimeSecretVersion: "2",
  secretProviderClass: "account-secrets-test",
  keyVersion: "27",
  settings: {
    OPENSTEER_EXAMPLE_KEY_PATH: "/var/run/opensteer-example/guest-key",
    OPENSTEER_EXAMPLE_ORIGIN: "https://accounts.opensteer.com",
    OPENSTEER_EXAMPLE_CAPACITY: "20",
    OPENSTEER_EXAMPLE_IDLE_MINUTES: "30",
  },
};
const activeKey = {
  name: "account-extension-key",
  csi: { volumeAttributes: { secretProviderClass: "account-example-key-v27" } },
};
const plain = registry + "/account@sha256:" + "b".repeat(64);
const readyAccount = {
  metadata: {
    uid: "public-account",
    generation: 9,
    annotations: {
      "opensteer.dev/source-revision": source,
      "deployment.kubernetes.io/revision": "5",
    },
  },
  spec: { replicas: 2, template: { spec: { containers: [{ name: "account", image: plain }] } } },
  status: { observedGeneration: 9, replicas: 2, updatedReplicas: 2, availableReplicas: 2 },
};
// Read from the image's own recipe, so that a new start there is one this release has to accept.
const [, start] = /^FROM \S+ AS node-runtime\n(?:(?!FROM ).*\n)*?ENTRYPOINT (.+)$/mu.exec(
  readFileSync(path.join(root, "deploy/container/Containerfile"), "utf8"),
);
const identity = {
  Os: "linux",
  Architecture: "amd64",
  RepoDigests: [image],
  Config: {
    Labels: {
      "io.opensteer.upstream": source,
      "io.opensteer.account-extension": "workspace-v1",
      "org.opencontainers.image.version": version,
      "io.opensteer.development": "false",
    },
    Env: ["OPENSTEER_SOURCE_REVISION=" + source, "OPENSTEER_RELEASE_VERSION=" + version],
    Entrypoint: JSON.parse(start),
    Cmd: ["node", "dist-example/example-account.js"],
  },
};

// Exercise the real release script and public templates. No client can reach
// a registry, cluster or credential store. Capture the Kustomize inputs too.
function release({
  configText = JSON.stringify(config),
  record = identity,
  bindings = {},
  live = configText ? readyAccount : undefined,
  ref = "--release",
  env = {},
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "account-release-"));
  try {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    const stub = (command, body) =>
      writeFileSync(
        path.join(bin, command),
        `#!/usr/bin/env bash
set -eu
[[ -z "\${ACCOUNT_EXTENSION_CONFIG:-}" ]] || exit 99
echo "${command} $*" >> "$FAKE_DIR/calls"
${body}
`,
        { mode: 0o755 },
      );
    writeFileSync(path.join(dir, "live"), live ? JSON.stringify(live) : "");
    for (const [name, body] of Object.entries(bindings))
      writeFileSync(path.join(dir, name), JSON.stringify(body));
    writeFileSync(path.join(dir, "record"), JSON.stringify([record]));
    stub(
      "gcloud",
      `
case "$*" in
  "auth configure-docker "*) ;;
  "artifacts docker images describe "*--format=*) echo "sha256:${"b".repeat(64)}" ;;
  "artifacts docker images list "*)
    [[ "$FAIL" != list ]] || exit 1
    # The untagged attestation was written last. Only the tagged index has all the layers.
    if [[ "$*" == *"--include-tags --filter=tags:* "* ]]; then
      echo "$CACHE_DIGEST"
    else
      echo "sha256:${"d".repeat(64)}"
    fi ;;
  "artifacts docker images describe "*) [[ "$HAS_IMAGE" == 1 ]] ;;
  *) exit 98 ;;
esac`,
    );
    stub(
      "docker",
      `
case "$*" in
  "pull --platform linux/amd64 "*)
    echo "private-registry-diagnostic: $*" >&2
    [[ "$FAIL" != pull ]] ;;
  "image inspect "*) cat "$FAKE_DIR/record" ;;
  "build "*|"push "*) ;;
  *) exit 97 ;;
esac`,
    );
    stub(
      "kubectl",
      `
case "$*" in
  *"get deployment account"*)
    if [[ "$FAIL" == snapshot ]]; then echo private-snapshot-diagnostic >&2; exit 96; fi
    cat "$FAKE_DIR/live" ;;
  *"get secretproviderclass "*)
    if [[ "$FAIL" == class ]]; then echo private-csi-diagnostic >&2; exit 96;fi
    if [[ -f "$FAKE_DIR/$5" ]]; then cat "$FAKE_DIR/$5"; fi ;;
  kustomize*)
    base=$2
    if [[ -f "$2/key.json" ]]; then
      cp "$2/key.json" "$FAKE_DIR/key"
      cp "$2/kustomization.yaml" "$FAKE_DIR/overlay"
      base=$2/stage
    fi
    if [[ "$FAIL" == connection-changed ]]; then
      jq '.metadata.annotations["opensteer.dev/account-extension-connection"] = "stale"' "$FAKE_DIR/live" > "$FAKE_DIR/changed"
      mv "$FAKE_DIR/changed" "$FAKE_DIR/live"
    fi
    if [[ "$FAIL" == changed ]]; then
      echo '{"metadata":{"annotations":{"opensteer.dev/account-extension":"example"}},"spec":{}}' > "$FAKE_DIR/live"
    fi
    if [[ "$FAIL" == render ]]; then
      echo private-render-diagnostic >&2
      exit 96
    fi
    if command -v kustomize >/dev/null; then
      touch "$FAKE_DIR/rendered"
      kustomize build "$2"
    else
      cat "$base/account.yaml"
    fi ;;
  *"set-last-applied"*) cat > "$FAKE_DIR/recorded" ;;
  "apply --dry-run=server -f -") cat > /dev/null ;;
  "apply -f -")
    if [[ -f "$FAKE_DIR/applied" ]]; then
      [[ -f "$FAKE_DIR/ready" && "$FAIL" != interrupt ]] || exit 95
      cat > "$FAKE_DIR/after"
      exit 0
    fi
    cat > "$FAKE_DIR/applied"
    if [[ "$FAIL" == apply ]]; then
      echo private-apply-diagnostic >&2
      cat "$FAKE_DIR/applied"
      exit 95
    fi
    if [[ "$FAIL" == rollout ]]; then
      jq '.metadata.annotations["deployment.kubernetes.io/revision"] = "6"' "$FAKE_DIR/live" > "$FAKE_DIR/failed"
      mv "$FAKE_DIR/failed" "$FAKE_DIR/live"
    fi ;;
  *"rollout status"*)
    [[ "$FAIL" != rollout || -f "$FAKE_DIR/undo" ]] || exit 95
    touch "$FAKE_DIR/ready"
    if [[ "$FAIL" != reconnected && -f "$FAKE_DIR/rendered" && ! -f "$FAKE_DIR/undo" ]] && ! grep -q '^kind: NetworkPolicy' "$FAKE_DIR/applied"; then
      jq 'del(.metadata.annotations["opensteer.dev/account-extension-connection"]) |
        .spec.template.spec.volumes |= map(select(.name != "account-extension-connection"))' "$FAKE_DIR/live" > "$FAKE_DIR/ready"
      cp "$FAKE_DIR/ready" "$FAKE_DIR/live"
    fi ;;
  *"rollout undo"*) touch "$FAKE_DIR/undo" ;;
  *) exit 94 ;;
esac`,
    );
    const result = spawnSync("bash", [script, ref, source], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: bin + ":" + process.env.PATH,
        TMPDIR: dir,
        FAKE_DIR: dir,
        FAIL: "",
        HAS_IMAGE: "0",
        CACHE_DIGEST: "sha256:" + "c".repeat(64),
        VERSION: version,
        ACCOUNT_ARTIFACT_IMAGE: registry + "/account",
        ACCOUNT_EXTENSION_CONFIG: configText,
        ACCOUNT_GCP_PROJECT: "example-account",
        ACCOUNT_GCP_SERVICE_ACCOUNT: "service@account.example.test",
        ACCOUNT_CLOUD_SQL_INSTANCE: config.sqlInstance,
        ACCOUNT_CLOUD_SQL_PRIVATE_IP: "10.1.2.3",
        ACCOUNT_SECRET_PROVIDER_CLASS: "account-secrets-test",
        ACCOUNT_AUTH_SECRET_VERSION: "1",
        ACCOUNT_RUNTIME_SECRET_VERSION: "2",
        ACCOUNT_APP_REVIEW_SECRET_VERSION: "3",
        ACCOUNT_DATABASE_URL: "postgresql://test@127.0.0.1:5432/test",
        ACCOUNT_APNS_KEY_ID: "id",
        ACCOUNT_APNS_TEAM_ID: "team",
        ACCOUNT_APPLE_SIGN_IN_KEY_ID: "apple",
        ACCOUNT_APPLE_SIGN_IN_TEAM_ID: "team",
        ACCOUNT_APP_REVIEW_EMAIL: "example@example.test",
        ...env,
      },
    });
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(
      output,
      /private-\w+-diagnostic|OPENSTEER_EXAMPLE|example-account@|private-value/,
    );
    const file = (name) =>
      existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : "";
    return {
      status: result.status,
      output,
      calls: file("calls"),
      applied: file("applied"),
      after: file("after"),
      key: file("key"),
      overlay: file("overlay"),
      rendered: existsSync(path.join(dir, "rendered")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refused(inputs) {
  const result = release(inputs);
  assert.notEqual(result.status, 0, "unexpected acceptance");
  assert.doesNotMatch(result.calls, /docker (?:build|push)|\bapply\b|rollout/);
  assert.equal(result.applied, "");
  return result;
}

test("an image built ahead touches no cluster, and nothing builds it twice", () => {
  const push = "docker push " + registry + "/account:" + source;
  const built = release({ ref: "--build" });
  assert.equal(built.status, 0, built.output);
  assert.match(built.calls, /docker build .*--target control-plane/);
  assert.ok(built.calls.includes(push));
  assert.doesNotMatch(built.calls, /kubectl/);
  for (const ref of ["--build", "--release"]) {
    const later = release({ ref, env: { HAS_IMAGE: "1" } });
    assert.equal(later.status, 0, later.output);
    assert.doesNotMatch(later.calls, /docker (?:build|push)/);
  }
});

test("Account reuses the latest available image across skipped commits and builds on cache misses", () => {
  const previous = release({ ref: "--build" });
  assert.equal(previous.status, 0, previous.output);
  assert.ok(
    previous.calls.includes(
      "gcloud artifacts docker images list " +
        registry +
        "/account --include-tags --filter=tags:* --sort-by=~updateTime --limit=1 --format=value(version)",
    ),
  );
  assert.ok(
    previous.calls.includes("--cache-from " + registry + "/account@sha256:" + "c".repeat(64)),
  );
  for (const env of [{ CACHE_DIGEST: "" }, { CACHE_DIGEST: "not-a-digest" }, { FAIL: "list" }]) {
    const cold = release({ ref: "--build", env });
    assert.equal(cold.status, 0, cold.output);
    assert.match(cold.calls, /docker build .*--target control-plane/);
    assert.doesNotMatch(cold.calls, /--cache-from/);
    assert.ok(cold.calls.includes("docker push " + registry + "/account:" + source));
  }
});

test("release keeps the public Account and stages only the read-only, pinned provider", () => {
  const result = release();
  assert.equal(result.status, 0, result.output);
  assert.ok(result.calls.includes("docker pull --platform linux/amd64 " + image));
  assert.ok(result.calls.includes("docker image inspect " + image));
  assert.match(result.calls, /docker build .*--target control-plane/);
  assert.ok(result.calls.includes("docker push " + registry + "/account:" + source));
  const key = JSON.parse(result.key);
  assert.equal(key.kind, "SecretProviderClass");
  assert.equal(key.metadata.namespace, "opensteer-system");
  assert.deepEqual(parse(key.spec.parameters.secrets), [
    {
      resourceName: "projects/example-account/secrets/opensteer-example-guest-key/versions/27",
      path: "guest-key",
    },
  ]);
  const overlay = JSON.parse(result.overlay);
  assert.deepEqual(overlay.resources, ["stage", "key.json"]);
  const patch = JSON.parse(overlay.patches[0].patch);
  const added = (suffix) =>
    patch.filter((op) => op.op === "add" && op.path.endsWith(suffix)).map((op) => op.value);
  const [installer] = added("/initContainers/-");
  assert.equal(installer.image, image);
  assert.deepEqual(installer.command, ["node", "--input-type=module", "--eval"]);
  assert.match(installer.args[0], /\/app\/dist-example\/workspace-v1\.mjs/);
  const installPath = "/var/run/opensteer-account-extension";
  assert.deepEqual(installer.volumeMounts, [
    { name: "account-extension-code", mountPath: installPath },
  ]);
  assert.equal(installer.env, undefined);
  assert.equal(installer.envFrom, undefined);
  const appEnv = Object.fromEntries(added("/env/-").map(({ name, value }) => [name, value]));
  assert.deepEqual(appEnv, {
    OPENSTEER_ACCOUNT_WORKSPACE_API: "1",
    OPENSTEER_ACCOUNT_WORKSPACE_SETTINGS: JSON.stringify(config.settings),
  });
  const [codeVolume, secret] = added("/volumes/-");
  assert.deepEqual(codeVolume.emptyDir, { medium: "Memory", sizeLimit: "16Mi" });
  assert.deepEqual(secret, {
    ...activeKey,
    csi: { ...activeKey.csi, readOnly: true, driver: "secrets-store-gke.csi.k8s.io" },
  });
  assert.deepEqual(added("/volumeMounts/-"), [
    { name: codeVolume.name, mountPath: installPath, readOnly: true },
    { name: secret.name, mountPath: "/var/run/opensteer-example", readOnly: true },
  ]);
  const deployment = parseAllDocuments(result.applied)
    .map((d) => d.toJS())
    .find((d) => d.kind === "Deployment");
  const pod = deployment.spec.template.spec;
  assert.equal(pod.containers[0].image, plain);
  assert.equal(pod.initContainers[1].image, plain);
  assert.equal(deployment.metadata.annotations["opensteer.dev/source-revision"], source);
  if (result.rendered) {
    assert.equal(deployment.metadata.annotations["opensteer.dev/account-extension"], "example");
    assert.deepEqual(
      pod.initContainers.map((c) => c.name),
      ["cloud-sql-proxy", "expand-runtime-secrets", "install-account-extension"],
    );
    assert.equal(pod.initContainers[2].image, image);
    assert.equal(
      pod.containers[0].env.find((e) => e.name === "OPENSTEER_ACCOUNT_WORKSPACE_SETTINGS").value,
      JSON.stringify(config.settings),
    );
  }
});

test("unconfigured releases build or reuse only the ordinary source tag, then apply its digest", () => {
  for (const cached of ["0", "1"]) {
    const result = release({ configText: "", env: { HAS_IMAGE: cached } });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.overlay, "");
    assert.equal(result.key, "");
    assert.doesNotMatch(result.calls, /docker pull|docker image inspect/);
    assert.ok(
      result.calls.includes(
        "gcloud artifacts docker images describe " + registry + "/account:" + source,
      ),
    );
    if (cached === "0") {
      assert.ok(
        result.calls.includes(
          "docker build --file deploy/container/Containerfile --target control-plane",
        ),
      );
      assert.ok(result.calls.includes("--build-arg BUILDKIT_INLINE_CACHE=1"));
      assert.ok(result.calls.includes("--build-arg OPENSTEER_RELEASE_VERSION=" + version));
      assert.ok(result.calls.includes("--build-arg OPENSTEER_SOURCE_REVISION=" + source));
      assert.ok(result.calls.includes("docker push " + registry + "/account:" + source));
    } else assert.doesNotMatch(result.calls, /docker (?:build|push)/);
    assert.ok(result.applied.includes(registry + "/account@sha256:" + "b".repeat(64)));
    assert.doesNotMatch(result.applied, /account-extension|OPENSTEER_EXAMPLE/);
  }
});

test("Account cookie stage is pinned in the rendered ConfigMap and validated before deploy", () => {
  for (const stage of ["", "prepare", "move", "only-new"]) {
    const result = release({ configText: "", env: { OPENSTEER_ACCOUNT_COOKIE_STAGE: stage } });
    assert.equal(result.status, 0, result.output);
    if (result.rendered)
      assert.ok(result.applied.includes("OPENSTEER_ACCOUNT_COOKIE_STAGE: " + (stage || "move")));
  }
  refused({ env: { OPENSTEER_ACCOUNT_COOKIE_STAGE: "unknown" } });
});

test("a missing descriptor cannot replace an existing extension, including after a rollout undo", () => {
  const key = {
    name: "OPENSTEER_EXAMPLE_KEY_PATH",
    value: config.settings.OPENSTEER_EXAMPLE_KEY_PATH,
  };
  for (const [annotations, pod] of [
    [{ "opensteer.dev/account-extension": "example" }, {}],
    [{}, { initContainers: [{ name: "account-extension-migrate" }] }],
    [{}, { initContainers: [{ name: "install-account-extension" }] }],
    [{}, { volumes: [{ name: "account-extension-code" }] }],
    [{}, { volumes: [{ name: "account-extension-key" }] }],
    [{}, { containers: [{ name: "account", image }] }],
    [{}, { containers: [{ name: "account", image: "previous-registry.example/app", env: [key] }] }],
  ]) {
    const result = refused({
      configText: "",
      live: { metadata: { annotations }, spec: { template: { spec: pod } } },
    });
    assert.match(result.output, /requires its managed extension/);
    assert.doesNotMatch(result.calls, /docker|gcloud/);
  }
});

test("takes the named extension out again, and no other nor one with a live connection", () => {
  const live = {
    metadata: { annotations: { "opensteer.dev/account-extension": "example" } },
    spec: {
      template: { spec: { containers: [{ name: "account", image: plain }], volumes: [activeKey] } },
    },
  };
  const configText = JSON.stringify({ withdraw: "example" });
  const result = release({ live, configText });
  assert.equal(result.status, 0, result.output);
  assert.ok(result.applied.includes(plain));
  assert.doesNotMatch(result.applied, /account-extension|WORKSPACE_API/);
  assert.equal(result.key, "");
  // Named in every later release too, it changes nothing more.
  assert.equal(release({ configText }).status, 0);

  refused({ live, configText: JSON.stringify({ withdraw: "other" }) });
  // After a rollout undo the annotations are gone, and only the mounted key names it.
  const undone = structuredClone(live);
  undone.metadata.annotations = {};
  assert.equal(release({ live: undone, configText }).status, 0);
  refused({ live: undone, configText: JSON.stringify({ withdraw: "other" }) });
  // What names nobody is nobody's to take out.
  undone.spec.template.spec.volumes = [{ name: "account-extension-code" }];
  refused({ live: undone, configText });
  undone.spec.template.spec.initContainers = [{ name: "install-account-extension", image }];
  assert.equal(release({ live: undone, configText }).status, 0);
  refused({ live, configText: JSON.stringify({ withdraw: "example", name: "example" }) });
  refused({ live, configText: '{"withdraw":"other","withdraw":"example"}' });
  live.metadata.annotations["opensteer.dev/account-extension-connection"] = "0".repeat(20);
  refused({ live, configText });
});

test("a later public release keeps the reviewed provider and cannot silently rotate the guest key", () => {
  const ancestor = execFileSync("git", ["rev-parse", "HEAD^"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const live = {
    metadata: {
      annotations: {
        "opensteer.dev/account-extension": "example",
        "opensteer.dev/source-revision": ancestor,
      },
    },
    spec: {
      template: { spec: { containers: [{ name: "account", image: plain }], volumes: [activeKey] } },
    },
  };
  const prior = { ...config, revision: ancestor, version: "1.2.2" };
  const record = structuredClone(identity);
  record.Config.Labels["io.opensteer.upstream"] = ancestor;
  record.Config.Labels["org.opencontainers.image.version"] = prior.version;
  record.Config.Env = [
    "OPENSTEER_SOURCE_REVISION=" + ancestor,
    "OPENSTEER_RELEASE_VERSION=" + prior.version,
  ];
  const result = release({ live, configText: JSON.stringify(prior), record });
  assert.equal(result.status, 0, result.output);
  assert.match(result.calls, /set-last-applied/);
  assert.ok(result.calls.includes("docker push " + registry + "/account:" + source));
  assert.ok(result.applied.includes(plain));
  assert.equal(JSON.parse(result.key).metadata.name, "account-example-key-v27");
  assert.equal(release({ live, ref: plain }).status, 0);
  refused({ live, configText: JSON.stringify({ ...config, keyVersion: "28" }) });
  live.metadata.annotations["opensteer.dev/account-extension"] = "other";
  refused({ live });
  live.metadata.annotations = {};
  live.spec.template.spec.containers[0].image = image.replace(
    "example-account@",
    "another-account@",
  );
  refused({ live });
});

test("first use requires a healthy unextended Account at the target digest", () => {
  const stale = structuredClone(readyAccount);
  stale.spec.template.spec.containers[0].image = registry + "/account@sha256:" + "d".repeat(64);
  for (const live of [
    null,
    stale,
    ...[
      { availableReplicas: 1 },
      { updatedReplicas: 1 },
      { observedGeneration: 8 },
      { replicas: 3 },
    ].map((patch) => ({
      ...readyAccount,
      status: { ...readyAccount.status, ...patch },
    })),
  ]) {
    const result = refused({ live, env: { HAS_IMAGE: "1" } });
    assert.match(result.output, /verify readiness before enabling/);
  }
});

test("a failed first rollout can restore a plain pod and retry only with the reviewed key", () => {
  const live = {
    ...readyAccount,
    metadata: {
      ...readyAccount.metadata,
      annotations: {
        ...readyAccount.metadata.annotations,
        "opensteer.dev/account-extension": "example",
        "opensteer.dev/account-extension-key": "account-example-key-v27",
      },
    },
  };
  assert.equal(release({ live, ref: plain }).status, 0);
  refused({ live, configText: "" });
  refused({ live, configText: JSON.stringify({ ...config, keyVersion: "28" }) });
});

test("mounted secret references are immutable through retries and rollbacks", () => {
  const stale = { spec: { provider: "gke", parameters: { secrets: "stale" } } };
  for (const name of [config.secretProviderClass, "account-example-key-v27"]) {
    const result = refused({ bindings: { [name]: stale } });
    assert.match(result.output, /new SecretProviderClass/);
  }
  const key = JSON.parse(release().key);
  const existing = release({ bindings: { "account-example-key-v27": key } });
  assert.equal(existing.status, 0, existing.output);
  refused({ env: { FAIL: "class" } });
});

test("rechecks Account after image preparation and refuses unreadable or changed deployments", () => {
  const ordinary = {
    metadata: { annotations: { "opensteer.dev/source-revision": source } },
    spec: {
      template: {
        spec: { containers: [{ name: "account", image: registry + "/public-account:tag" }] },
      },
    },
  };
  const ok = release({
    configText: "",
    live: ordinary,
    env: { ACCOUNT_ARTIFACT_IMAGE: registry + "/public-account" },
  });
  assert.equal(ok.status, 0, ok.output);
  for (const configText of ["", JSON.stringify(config)]) {
    const failure = refused({ configText, env: { FAIL: "snapshot" } });
    assert.match(failure.output, /Cannot read/);
    const changed = refused({ configText, env: { FAIL: "changed", HAS_IMAGE: "1" } });
    assert.match(changed.output, /changed during release/);
  }
});

test("rejects incomplete or unsafe settings and source drift before a registry operation", () => {
  for (const patch of [
    { api: "workspace-v2" },
    { api: undefined },
    { provider: "unexpected" },
    { name: "bad/id" },
    { keyVersion: undefined },
    { keyVersion: "latest" },
    { keyVersion: 17 },
    { keyVersion: "0" },
    { revision: "a".repeat(40) },
    { revision: "HEAD" },
    { version: "0.0.0" },
    { project: "example-prod" },
    { sqlInstance: "another" },
    { runtimeSecretVersion: "22" },
    { secretProviderClass: "old-class" },
    { image: image.split("@")[0] + ":latest" },
    { image: image.replace("/release/", "/other/") },
    { image: image.replace("example-account@", "example-worker@") },
    ...[
      { OPENSTEER_EXAMPLE_KEY_PATH: "/var/run/another-key" },
      { OPENSTEER_EXAMPLE_KEY_FILE: "private-value" },
      { NODE_OPTIONS: "1" },
      { OPENSTEER_EXAMPLE_CAPACITY: "-1" },
      { OPENSTEER_EXAMPLE_IDLE_MINUTES: "30\nnext: value" },
      { OPENSTEER_EXAMPLE_ORIGIN: "https://another.example.test" },
    ].map((extra) => ({ settings: { ...config.settings, ...extra } })),
  ]) {
    const result = refused({ configText: JSON.stringify({ ...config, ...patch }) });
    assert.doesNotMatch(result.calls, /docker|gcloud/);
  }
  refused({ configText: '{"invalid":"private-value"' });
  refused({ configText: '{"keyVersion":"123",' + JSON.stringify(config).slice(1) });
  refused({
    configText: JSON.stringify(config).replace(
      '"settings":{',
      '"settings":{"OPENSTEER_EXAMPLE_CAPACITY":"30",',
    ),
  });
  refused({ ref: image });
  refused({ env: { VERSION: "" } });
  refused({ env: { ACCOUNT_DEPLOY_DIR: path.join(root, "deploy/account") } });
});

test("refuses mismatched registry data, development images, and a different service from the same build", () => {
  const labels = identity.Config.Labels;
  for (const record of [
    { ...identity, RepoDigests: [registry + "/example-account@sha256:" + "c".repeat(64)] },
    { ...identity, RepoDigests: image },
    { ...identity, Architecture: "arm64" },
    { ...identity, Config: { ...identity.Config, Cmd: ["node", "dist/main.js"] } },
    ...[
      ["node"],
      ["/usr/bin/tini", "--", "node", "/usr/local/bin/opensteer-entrypoint.mjs"],
      ["/tmp/tini", "--", "/usr/local/bin/node", "/usr/local/bin/opensteer-entrypoint.mjs"],
      ["tini", "--", "node", "/usr/local/bin/opensteer-entrypoint.mjs", "--inspect"],
    ].map((Entrypoint) => ({ ...identity, Config: { ...identity.Config, Entrypoint } })),
    {
      ...identity,
      Config: {
        ...identity.Config,
        Env: [...identity.Config.Env, "OPENSTEER_RELEASE_VERSION=0.0.1"],
      },
    },
    { ...identity, Config: { ...identity.Config, Env: [] } },
    ...[
      { "io.opensteer.account-extension": "workspace-v2" },
      { "io.opensteer.upstream": "b".repeat(40) },
      { "org.opencontainers.image.version": "1.2.2" },
      { "io.opensteer.development": "true" },
    ].map((patch) => ({
      ...identity,
      Config: { ...identity.Config, Labels: { ...labels, ...patch } },
    })),
  ])
    refused({ record });
  refused({ env: { FAIL: "pull" } });
  refused({ env: { FAIL: "render", HAS_IMAGE: "1" } });
});

test("still takes an extension built before the image named its start programs by path", () => {
  const Entrypoint = ["tini", "--", "node", "/usr/local/bin/opensteer-entrypoint.mjs"];
  const older = release({ record: { ...identity, Config: { ...identity.Config, Entrypoint } } });
  assert.equal(older.status, 0, older.output);
});

test("redacts failed apply diagnostics and restores the previous pod on a failed rollout", () => {
  const result = release({ env: { FAIL: "apply" } });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /Managed Account release failed/);
  assert.doesNotMatch(result.calls, /rollout/);
  const failed = release({ env: { FAIL: "rollout" } });
  assert.notEqual(failed.status, 0);
  assert.match(failed.calls, /rollout undo deployment\/account/);
});

test("allows a complete artifact identity and refuses partial pins, routes and free-form settings", () => {
  const settings = {
    ...config.settings,
    OPENSTEER_EXAMPLE_ARTIFACT_PROJECT: "example-archives",
    OPENSTEER_EXAMPLE_ARTIFACT_SHA256: "f".repeat(64),
    OPENSTEER_EXAMPLE_ARTIFACT_REVISION: source,
    OPENSTEER_EXAMPLE_ARTIFACT_VERSION: version,
  };
  const withPins = (patch) => ({
    configText: JSON.stringify({ ...config, settings: { ...settings, ...patch } }),
  });
  const ok = release(withPins({}));
  assert.equal(ok.status, 0, ok.output);
  for (const patch of [
    { OPENSTEER_EXAMPLE_ARTIFACT_PROJECT: undefined },
    { OPENSTEER_EXAMPLE_ARTIFACT_PROJECT: "https://example.com" },
    { OPENSTEER_EXAMPLE_ARTIFACT_SHA256: "0".repeat(64) },
    { OPENSTEER_EXAMPLE_ARTIFACT_REVISION: "latest" },
    { OPENSTEER_EXAMPLE_ARTIFACT_VERSION: "1" },
    { OPENSTEER_EXAMPLE_ARTIFACT_EXTRA: "1" },
    { OPENSTEER_EXAMPLE_URL: "https://example.com" },
  ])
    refused(withPins(patch));
});

test("only PCC accepts a named Compute Engine image in the build project, or in that of its pinned payload", () => {
  const path = "projects/example-builds/global/images/worker-20261214";
  const inputs = (value, key = "OPENSTEER_PCC_IMAGE", pins = {}) => ({
    configText: JSON.stringify({
      ...config,
      name: "pcc",
      image: image.replace("example-account@", "pcc-account@"),
      settings: {
        OPENSTEER_PCC_KEY_PATH: "/var/run/opensteer-pcc/guest-key",
        OPENSTEER_PCC_ORIGIN: config.settings.OPENSTEER_EXAMPLE_ORIGIN,
        [key]: value,
        ...pins,
      },
    }),
    record: JSON.parse(
      JSON.stringify(identity)
        .replaceAll("example-account", "pcc-account")
        .replace("dist-example", "dist-pcc"),
    ),
  });
  const result = release(inputs(path));
  assert.equal(result.status, 0, result.output);
  assert.ok(result.overlay.includes(path));
  refused(inputs(path, "OPENSTEER_PCC_OTHER"));
  const pins = {
    OPENSTEER_PCC_ARTIFACT_PROJECT: "example-archives",
    OPENSTEER_PCC_ARTIFACT_SHA256: "f".repeat(64),
    OPENSTEER_PCC_ARTIFACT_REVISION: source,
    OPENSTEER_PCC_ARTIFACT_VERSION: version,
  };
  const beside = path.replace("example-builds", "example-archives");
  const pinned = release(inputs(beside, undefined, pins));
  assert.equal(pinned.status, 0, pinned.output);
  assert.ok(pinned.overlay.includes(beside));
  // One project, never either of the two, and none by half a pin.
  refused(inputs(path, undefined, pins));
  refused(inputs(beside, undefined, { ...pins, OPENSTEER_PCC_ARTIFACT_SHA256: undefined }));
  refused(inputs(beside + "/child", undefined, pins));
  const invalidProject = inputs(path);
  refused({
    configText: invalidProject.configText.replaceAll("example-builds", "ab"),
    env: { ACCOUNT_ARTIFACT_IMAGE: registry.replace("example-builds", "ab") + "/account" },
  });
  for (const invalid of [
    "42",
    "https://example.org/" + path,
    path + "/child",
    path + "-",
    path + "\n",
    path.replace("example-builds", ".."),
    path.replace("example-builds", "other-builds"),
    path.replace("example-builds", config.project),
    path.replace("images/", "images/family/"),
    path + "x".repeat(64),
  ])
    refused(inputs(invalid));
});

const files = {
  "file.ca.crt": "projects/other-service/secrets/example-remote-ca/versions/12",
  "file.client.crt": "projects/other-service/secrets/example-remote-cert/versions/4",
  "file.client.key": "projects/other-service/secrets/example-remote-key/versions/9",
};
const connection = {
  slug: "remote",
  origin: "https://control.example.internal:8443",
  domain: "service.example.org",
  egress: "10.42.0.11/32",
  ...files,
};
const connected = (patch = {}) =>
  JSON.stringify({ ...config, connection: { ...connection, ...patch } });
const objects = (result) => parseAllDocuments(result.applied).map((doc) => doc.toJS());

test("the optional connection adds exactly one destination and one read-only mount to Account", (t) => {
  const base = release({});
  const result = release({ configText: connected() });
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /other-service|control.example|10\.42\.0\.11|client\.key/);
  if (!result.rendered) return t.skip("requires Kustomize");
  const expected = objects(base);
  const rendered = objects(result);
  const key = rendered.find(
    (o) => o.kind === "SecretProviderClass" && o.metadata.name.startsWith("account-connection-"),
  );
  assert.deepEqual(
    parse(key.spec.parameters.secrets),
    Object.entries(files).map(([file, resourceName]) => ({ resourceName, path: file.slice(5) })),
  );
  assert.equal(key.spec.provider, "gke");
  assert.equal(key.metadata.namespace, "opensteer-system");
  const deployment = expected.find((o) => o.kind === "Deployment");
  const marker = "opensteer.dev/account-extension-connection";
  const route = rendered.find((o) => o.kind === "Deployment").metadata.annotations[marker];
  assert.match(route, /^[a-f0-9]{20}$/u);
  deployment.metadata.annotations[marker] = route;
  const pod = deployment.spec.template.spec;
  pod.containers[0].env.push(
    { name: "OPENSTEER_EXAMPLE_REMOTE_CONTROLLER", value: connection.origin },
    { name: "OPENSTEER_EXAMPLE_REMOTE_DOMAIN", value: connection.domain },
  );
  const name = "account-extension-connection";
  pod.containers[0].volumeMounts.push({
    name,
    readOnly: true,
    mountPath: "/var/run/opensteer-example-remote",
  });
  pod.volumes.push({
    name,
    csi: {
      driver: "secrets-store-gke.csi.k8s.io",
      readOnly: true,
      volumeAttributes: { secretProviderClass: key.metadata.name },
    },
  });
  expected
    .find((o) => o.kind === "NetworkPolicy")
    .spec.egress.push({
      to: [{ ipBlock: { cidr: connection.egress } }],
      ports: [{ protocol: "TCP", port: 8443 }],
    });
  assert.deepEqual(
    rendered.filter((o) => o !== key),
    expected,
  );
  const live = {
    ...readyAccount,
    spec: deployment.spec,
    metadata: {
      ...readyAccount.metadata,
      annotations: { ...readyAccount.metadata.annotations, ...deployment.metadata.annotations },
    },
  };
  const bindings = { [key.metadata.name]: key };
  assert.equal(release({ live, bindings, configText: connected() }).status, 0);
  refused({ live });
  refused({ live, configText: connected({ egress: "10.42.0.12/32" }) });
  refused({
    live,
    configText: JSON.stringify({ ...config, connection: { withdraw: "0".repeat(20) } }),
  });
  const removal = release({
    live,
    configText: JSON.stringify({ ...config, connection: { withdraw: route } }),
  });
  assert.equal(removal.status, 0, removal.output);
  assert.deepEqual(
    objects(removal),
    objects(base).filter((o) => o.kind !== "NetworkPolicy"),
  );
  assert.deepEqual(
    parse(removal.after),
    objects(base).find((o) => o.kind === "NetworkPolicy"),
  );
  const rotated = release({
    live,
    bindings,
    configText: connected({ "file.client.key": files["file.client.key"].replace("/9", "/10") }),
  });
  assert.equal(rotated.status, 0, rotated.output);
  assert.ok(!rotated.applied.includes(key.metadata.name));
  assert.ok(rotated.applied.includes(route));
  refused({
    live,
    configText: connected(),
    bindings: {
      [key.metadata.name]: { spec: { provider: "gke", parameters: { secrets: "different" } } },
    },
  });
  const undo = { ...live, spec: readyAccount.spec };
  refused({ live: undo });
  assert.equal(release({ live: undo, configText: connected() }).status, 0);
  refused({ live, configText: connected(), env: { FAIL: "connection-changed", HAS_IMAGE: "1" } });
  const missing = structuredClone(live);
  delete missing.metadata.annotations[marker];
  refused({ live: missing });
  refused({ live: missing, configText: connected({ domain: "other.example.org" }) });
  assert.equal(release({ live: missing, configText: connected() }).status, 0);
  const withdrawn = { ...missing, spec: objects(base).find((o) => o.kind === "Deployment").spec };
  const repeat = release({
    live: withdrawn,
    configText: JSON.stringify({ ...config, connection: { withdraw: route } }),
  });
  assert.equal(repeat.status, 0, repeat.output);
  assert.equal(repeat.applied, removal.applied);
  assert.equal(repeat.after, removal.after);
  const half = structuredClone(live);
  half.spec.template.spec.volumes.find(
    (vol) => vol.name === name,
  ).csi.volumeAttributes.secretProviderClass = "unknown";
  refused({ live: half, configText: connected() });
});

const second = {
  slug: "remote2",
  origin: "https://control.second.internal:8443",
  domain: "second.example.org",
  egress: "10.43.0.11/32",
  "file.ca.crt": "projects/other-service/secrets/example-remote2-ca/versions/1",
  "file.client.key": "projects/other-service/secrets/example-remote2-key/versions/2",
};
const both = (patch = {}, first = connection) =>
  JSON.stringify({ ...config, connection: first, secondConnection: { ...second, ...patch } });

test("a second connection stands beside the first and changes nothing of it, coming or going", (t) => {
  const one = release({ configText: connected() });
  const result = release({ configText: both() });
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /other-service|control.second|10\.43\.0\.11|client\.key/);
  if (!result.rendered) return t.skip("requires Kustomize");
  const volume = "account-extension-second-connection";
  const marker = "opensteer.dev/" + volume;
  const rendered = objects(result);
  const [deployment, policy] = ["Deployment", "NetworkPolicy"].map((kind) =>
    rendered.find((o) => o.kind === kind),
  );
  const pod = deployment.spec.template.spec;
  const route = deployment.metadata.annotations[marker];
  const key = rendered.find((o) => o.metadata.name.startsWith("account-connection-" + route));
  const live = {
    ...readyAccount,
    spec: structuredClone(deployment.spec),
    metadata: {
      ...readyAccount.metadata,
      annotations: { ...readyAccount.metadata.annotations, ...deployment.metadata.annotations },
    },
  };
  // What is there because of it, and nothing else.
  delete deployment.metadata.annotations[marker];
  const taken = (list, wanted) => list.splice(list.findIndex(wanted), 1)[0];
  const [account] = pod.containers;
  assert.deepEqual(
    ["CONTROLLER", "DOMAIN"].map((name) =>
      taken(account.env, (entry) => entry.name === "OPENSTEER_EXAMPLE_REMOTE2_" + name),
    ),
    [
      { name: "OPENSTEER_EXAMPLE_REMOTE2_CONTROLLER", value: second.origin },
      { name: "OPENSTEER_EXAMPLE_REMOTE2_DOMAIN", value: second.domain },
    ],
  );
  assert.deepEqual(
    taken(account.volumeMounts, (entry) => entry.name === volume),
    { name: volume, readOnly: true, mountPath: "/var/run/opensteer-example-remote2" },
  );
  assert.equal(
    taken(pod.volumes, (entry) => entry.name === volume).csi.volumeAttributes.secretProviderClass,
    key.metadata.name,
  );
  assert.deepEqual(policy.spec.egress.pop(), {
    to: [{ ipBlock: { cidr: second.egress } }],
    ports: [{ protocol: "TCP", port: 8443 }],
  });
  assert.deepEqual(
    rendered.filter((o) => o !== key),
    objects(one),
  );
  // An Account with one gets the other, and is refused whenever a live one is not named.
  const before = structuredClone(live);
  delete before.metadata.annotations[marker];
  before.spec = objects(one).find((o) => o.kind === "Deployment").spec;
  assert.equal(release({ live: before, configText: both() }).status, 0);
  assert.equal(release({ live, configText: both() }).status, 0);
  refused({ live });
  refused({ live, configText: connected() });
  refused({ live, configText: both({ egress: "10.43.0.12/32" }) });
  const withdraw = live.metadata.annotations["opensteer.dev/account-extension-connection"];
  refused({ live, configText: both({}, { withdraw }) });
  refused({ live, configText: JSON.stringify({ ...config, connection: { withdraw } }) });
  const away = (id) =>
    JSON.stringify({ ...config, connection, secondConnection: { withdraw: id } });
  refused({ live, configText: away("0".repeat(20)) });
  // Taken out again, the first keeps its rule and its mount, in one apply.
  const removal = release({ live, configText: away(route) });
  assert.equal(removal.status, 0, removal.output);
  assert.equal(removal.applied, one.applied);
  assert.equal(removal.after, "");
});

test("refuses a second connection that is alone or shares a name with the first", () => {
  assert.equal(release({ configText: both() }).status, 0);
  refused({ configText: JSON.stringify({ ...config, secondConnection: second }) });
  for (const key of ["slug", "origin", "domain", "egress"])
    refused({ configText: both({ [key]: connection[key] }) });
  refused({ configText: both({ "file.ca.crt": files["file.ca.crt"] }) });
  refused({ configText: both({ origin: "http://control.second.internal" }) });
  refused({ configText: both({ command: "private-value" }) });
  refused({
    configText: both().replace('"secondConnection":', '"secondConnection":{},"secondConnection":'),
  });
});

test("implicit and explicit HTTPS port 443 produce the same connection and network rule", (t) => {
  const origin = "https://control.example.internal";
  const implicit = release({ configText: connected({ origin }) });
  const explicit = release({ configText: connected({ origin: origin + ":443" }) });
  assert.equal(implicit.status, 0, implicit.output);
  assert.equal(explicit.status, 0, explicit.output);
  assert.equal(explicit.applied, implicit.applied);
  if (!implicit.rendered) return t.skip("requires Kustomize");
  const policy = objects(implicit).find((o) => o.kind === "NetworkPolicy");
  assert.deepEqual(policy.spec.egress.at(-1), {
    to: [{ ipBlock: { cidr: connection.egress } }],
    ports: [{ protocol: "TCP", port: 443 }],
  });
});

test("a failed withdrawal leaves the live rule for restored pods", (t) => {
  const entry = withdrawal(t);
  if (!entry) return;
  const failed = release({ ...entry, env: { FAIL: "rollout" } });
  assert.notEqual(failed.status, 0);
  assert.match(failed.calls, /rollout undo deployment\/account/);
  assert.ok(objects(failed).some((o) => o.kind === "Deployment"));
  assert.ok(!objects(failed).some((o) => o.kind === "NetworkPolicy"));
  assert.equal(failed.after, "");
});

test("withdrawal interrupted after rollout leaves the rule until a retry, then repeats safely", (t) => {
  const entry = withdrawal(t);
  if (!entry) return;
  const interrupted = release({ ...entry, env: { FAIL: "interrupt" } });
  assert.notEqual(interrupted.status, 0);
  assert.match(interrupted.calls, /rollout status/);
  assert.doesNotMatch(interrupted.calls, /rollout undo/);
  assert.ok(!objects(interrupted).some((o) => o.kind === "NetworkPolicy"));
  assert.equal(interrupted.after, "");
  const next = objects(interrupted).find((o) => o.kind === "Deployment");
  const retry = {
    live: { ...next, metadata: { ...next.metadata, uid: readyAccount.metadata.uid } },
    configText: entry.configText,
  };
  const done = release(retry);
  assert.equal(done.status, 0, done.output);
  assert.deepEqual(
    parse(done.after),
    objects(release()).find((o) => o.kind === "NetworkPolicy"),
  );
  const repeat = release(retry);
  assert.equal(repeat.status, 0, repeat.output);
  assert.equal(repeat.applied, done.applied);
  assert.equal(repeat.after, done.after);
});

test("withdrawal never removes a rule for a connection restored during rollout", (t) => {
  const entry = withdrawal(t);
  if (!entry) return;
  const changed = release({ ...entry, env: { FAIL: "reconnected" } });
  assert.notEqual(changed.status, 0);
  assert.match(changed.calls, /rollout status/);
  assert.equal(changed.after, "");
  assert.doesNotMatch(changed.calls, /rollout undo/);
});

function withdrawal(t) {
  const result = release({ configText: connected() });
  assert.equal(result.status, 0, result.output);
  if (!result.rendered) return t.skip("requires Kustomize");
  const deployment = objects(result).find((o) => o.kind === "Deployment");
  const annotations = deployment.metadata.annotations;
  const withdraw = annotations["opensteer.dev/account-extension-connection"];
  return {
    live: {
      ...readyAccount,
      spec: deployment.spec,
      metadata: {
        ...readyAccount.metadata,
        annotations: { ...readyAccount.metadata.annotations, ...annotations },
      },
    },
    configText: JSON.stringify({ ...config, connection: { withdraw } }),
  };
}

test("refuses ambiguous connections before pulling any image", () => {
  for (const patch of [
    { slug: "arbitrary-path" },
    { slug: "" },
    { domain: "*.example.org" },
    { domain: "EXAMPLE.ORG" },
    { domain: "x..test" },
    { origin: "http://service.internal:443" },
    { origin: "https://service.internal:0" },
    { origin: "https://service.internal:0443" },
    { origin: "https://service.internal:443/" },
    { origin: "https://u:p@service.internal:8080" },
    { origin: connection.origin + "/api" },
    { origin: connection.origin + "?x" },
    { origin: "https://service.internal:65536" },
    { egress: "127.0.0.1/32" },
    { egress: "169.254.169.254/32" },
    { egress: "172.32.0.1/32" },
    { egress: "10.0.0.0/16" },
    { egress: "10.1.2.3/32" },
    { egress: "8.8.8.8/32" },
    { egress: "10.0.0.0/32\n" },
    { "file../leaf": files["file.ca.crt"] },
    { "file..": files["file.ca.crt"] },
    { "file.cert": "private-value" },
    { "file.key": files["file.client.key"] },
    { "file.client.key": files["file.client.key"].replace("/9", "/latest") },
    { "file.client.key": files["file.client.key"].replace("other-service", "another-service") },
    { "file.client.key": files["file.client.key"].replace("example-remote-", "example-") },
    { OPENSTEER_EXAMPLE_REMOTE_DOMAIN: "bad" },
    { extra: 1 },
    { withdraw: "a".repeat(20) },
  ]) {
    assert.doesNotMatch(
      refused({ configText: connected(patch) }).calls,
      /docker pull|configure-docker/,
    );
  }
  for (const entry of [
    null,
    [],
    {},
    {
      slug: "remote",
      origin: connection.origin,
      domain: connection.domain,
      egress: connection.egress,
    },
    {
      ...connection,
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [
          "file.n" + i,
          files["file.ca.crt"].replace("-ca/", "-n" + i + "/"),
        ]),
      ),
    },
  ]) {
    refused({ configText: JSON.stringify({ ...config, connection: entry }) });
  }
  refused({ configText: connected().replace('"slug":', '"slug":"other","slug":') });
  refused({ configText: connected().replace('"connection":', '"connection":{},"connection":') });
  refused({
    configText: JSON.stringify({
      ...config,
      connection,
      settings: { ...config.settings, OPENSTEER_EXAMPLE_REMOTE_DOMAIN: "3" },
    }),
  });
});
