import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./deploy-account.sh", import.meta.url));
const image = `registry.example/control-plane@sha256:${"a".repeat(64)}`;

// A real git history and a fake kubectl that records what the deploy did.
function fixture({
  rollout = 0,
  recovery = 0,
  refused = 0,
  migration = false,
  kustomizeOutput,
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "deploy-account-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Deploy Test");
  git("config", "user.email", "deploy@opensteer.invalid");
  git("config", "commit.gpgsign", "false");
  mkdirSync(path.join(root, "deploy/account"), { recursive: true });
  const commit = (message) => {
    writeFileSync(path.join(root, "deploy/account/note"), message);
    git("add", ".");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const older = commit("older");
  if (migration) {
    mkdirSync(path.join(root, "apps/control-plane/src/database"), { recursive: true });
    writeFileSync(path.join(root, "apps/control-plane/src/database/migrations.ts"), "additive");
  }
  const newer = commit("newer");
  const sibling = git("commit-tree", "HEAD^{tree}", "-p", older, "-m", "another change");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const kubectl = path.join(bin, "kubectl");
  writeFileSync(
    path.join(root, "kustomize-out"),
    kustomizeOutput ?? 'image: "@ACCOUNT_IMAGE@"\nrevision: "@SOURCE_REVISION@"\n',
  );
  writeFileSync(
    kubectl,
    `#!/usr/bin/env bash
set -eu
echo "$*" >> "$FAKE_DIR/calls"
case "$*" in
  *"set-last-applied"*) cat > "$FAKE_DIR/recorded" ;;
  *"get deployment account"*) cat "$FAKE_DIR/live" 2>/dev/null || true ;;
  kustomize*)
    dir="\${2:-}"
    if [[ -n "$dir" && -f "$dir/account.env" ]]; then
      hash=$(node -e 'const c=require("node:crypto"),f=require("node:fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex").slice(0,10))' "$dir/account.env")
      printf 'configMap: account-env-%s\n' "$hash"
      cat "$dir/account.env"
    elif [[ -n "$dir" && -f "$dir/network-policy.yaml" ]]; then
      cat "$dir/network-policy.yaml"
    else
      cat "$FAKE_DIR/kustomize-out"
    fi
    ;;
  "apply --dry-run=server -f -") cat > "$FAKE_DIR/asked"
    cp "$FAKE_DIR/recorded" "$FAKE_DIR/recorded-when-asked" 2>/dev/null || true
    exit ${refused} ;;
  "apply -f -") cat > "$FAKE_DIR/applied"
    if [[ -f "$FAKE_DIR/live" ]]; then
      jq --arg source "$FAKE_SOURCE" --arg image "$FAKE_IMAGE" '
        .metadata.annotations["opensteer.dev/source-revision"] = $source |
        .metadata.annotations["deployment.kubernetes.io/revision"] = (env.NEXT_REVISION // "8") |
        .spec.template.spec.containers = [{name:"account",image:$image}]' "$FAKE_DIR/live" > "$FAKE_DIR/new"
      mv "$FAKE_DIR/new" "$FAKE_DIR/live"
    fi ;;
  *"rollout undo"*) touch "$FAKE_DIR/undo" ;;
  *"rollout status"*)
    if [[ -f "$FAKE_DIR/undo" ]]; then exit ${recovery}; fi
    exit ${rollout} ;;
esac
`,
    { mode: 0o755 },
  );
  const run = (source, { live, ref = image, env = {} } = {}) => {
    if (live)
      writeFileSync(
        path.join(root, "live"),
        JSON.stringify({
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: {
            name: "account",
            namespace: "opensteer-system",
            labels: {},
            uid: "u",
            generation: 3,
            annotations: {
              "kubectl.kubernetes.io/last-applied-configuration": "stale",
              "deployment.kubernetes.io/revision": "7",
              "opensteer.dev/source-revision": live,
              kept: "yes",
            },
          },
          spec: { replicas: 2 },
          status: { observedGeneration: 3, replicas: 2, updatedReplicas: 2, availableReplicas: 2 },
        }),
      );
    const result = spawnSync("bash", [script, ref, source], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        ACCOUNT_EXTENSION_CONFIG: "",
        ...env,
        FAKE_DIR: root,
        FAKE_SOURCE: source,
        FAKE_IMAGE: ref,
        PATH: `${bin}:${process.env.PATH}`,
      },
    });
    const file = (name) =>
      existsSync(path.join(root, name)) ? readFileSync(path.join(root, name), "utf8") : "";
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      asked: file("asked"),
      recordedWhenAsked: file("recorded-when-asked"),
      applied: file("applied"),
      recorded: file("recorded"),
      calls: file("calls"),
    };
  };
  return {
    root,
    older,
    newer,
    sibling,
    run,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("rolls a descendant of the live source out with the pinned image and its revision", () => {
  const f = fixture();
  try {
    const result = f.run(f.newer, { live: f.older });
    assert.equal(result.status, 0);
    assert.equal(result.applied, `image: "${image}"\nrevision: "${f.newer}"\n`);
    // The live spec is recorded before the apply, without server-owned fields.
    assert.deepEqual(JSON.parse(result.recorded), {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name: "account",
        namespace: "opensteer-system",
        labels: {},
        annotations: { "opensteer.dev/source-revision": f.older, kept: "yes" },
      },
      spec: { replicas: 2 },
    });
    assert.ok(result.calls.indexOf("set-last-applied") < result.calls.indexOf("apply -f -"));
    // After a rollback kubectl's own record is of the release that failed. The question works out
    // what to remove from the record of what is live, exactly as the apply after it.
    assert.notEqual(result.recordedWhenAsked, "");
    assert.equal(result.recordedWhenAsked, result.recorded);
    assert.equal(result.asked, result.applied);
    assert.doesNotMatch(result.calls, /rollout undo/);
  } finally {
    f.cleanup();
  }
});

test("leaves the running Account alone when the cluster would refuse the new one", () => {
  const f = fixture({ refused: 1 });
  try {
    const result = f.run(f.newer, { live: f.older });
    assert.equal(result.status, 1);
    assert.equal(result.asked, `image: "${image}"\nrevision: "${f.newer}"\n`);
    assert.match(result.stderr, /would refuse this Account\. The running Account was not changed/);
    assert.equal(result.applied, "");
    assert.doesNotMatch(result.calls, /apply -f -|rollout/);
  } finally {
    f.cleanup();
  }
});

test("a rerun of an older source leaves the newer live Account alone", () => {
  const f = fixture();
  try {
    const result = f.run(f.older, { live: f.newer });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /leaving it/);
    assert.doesNotMatch(result.calls, /apply|rollout/);
  } finally {
    f.cleanup();
  }
});

test("rejects divergent revisions even with identical trees, before any write", () => {
  const f = fixture();
  try {
    const result = f.run(f.newer, { live: f.sibling });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /diverged/);
    assert.doesNotMatch(result.calls, /apply|rollout/);
  } finally {
    f.cleanup();
  }
});

test("a failed rollout restores the serving release and fails the job", () => {
  const f = fixture({ rollout: 1 });
  try {
    const result = f.run(f.newer, { live: f.older });
    assert.equal(result.status, 1);
    assert.match(result.calls, /rollout undo deployment\/account --to-revision=7/);
    assert.equal(result.calls.match(/rollout status/g)?.length, 2);
    assert.match(result.stderr, /previous Account template is ready/);
  } finally {
    f.cleanup();
  }
});

test("leaves healthy pods in place when public migrations, another rollout or a fresh install prevent undo", () => {
  for (const reason of ["migration", "changed", "fresh"]) {
    const f = fixture({ rollout: 1, migration: reason === "migration" });
    try {
      const result = f.run(f.newer, {
        live: reason === "fresh" ? undefined : f.older,
        env: reason === "changed" ? { NEXT_REVISION: "9" } : {},
      });
      assert.equal(result.status, 1, reason);
      assert.match(result.calls, /rollout status/);
      assert.doesNotMatch(result.calls, /rollout undo/);
      assert.match(result.stderr, /Repair forward|Refusing an automatic undo/);
    } finally {
      f.cleanup();
    }
  }
});

test("reports a failed attempt to recover the previous template", () => {
  const f = fixture({ rollout: 1, recovery: 1 });
  try {
    const result = f.run(f.newer, { live: f.older });
    assert.equal(result.status, 1);
    assert.match(result.calls, /rollout undo deployment\/account --to-revision=7/);
    assert.match(result.stderr, /did not confirm a healthy rollout/);
  } finally {
    f.cleanup();
  }
});

test("refuses unpinned images and live sources it cannot compare", () => {
  const f = fixture();
  try {
    assert.equal(f.run(f.newer, { ref: "registry.example/control-plane:latest" }).status, 1);
    const unknown = f.run(f.newer, { live: "b".repeat(40) });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Cannot compare/);
    assert.doesNotMatch(unknown.calls, /apply/);
  } finally {
    f.cleanup();
  }
});

test("substitutes environment placeholders, honors ACCOUNT_DEPLOY_DIR, and fails closed if any placeholder is missing", () => {
  const f = fixture({
    kustomizeOutput:
      'image: "@ACCOUNT_IMAGE@"\nproject: "@ACCOUNT_GCP_PROJECT@"\ndb: "@ACCOUNT_DATABASE_URL@"\n',
  });
  try {
    const missing = f.run(f.newer);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ACCOUNT_DATABASE_URL, ACCOUNT_GCP_PROJECT/);
    assert.doesNotMatch(missing.calls, /apply -f -/);

    const overlay = path.join(f.root, "private-overlay");
    mkdirSync(overlay, { recursive: true });
    const ok = f.run(f.newer, {
      env: {
        ACCOUNT_DEPLOY_DIR: overlay,
        ACCOUNT_GCP_PROJECT: "example-prod-project",
        ACCOUNT_DATABASE_URL: "postgresql://user@127.0.0.1:5432/db?sslmode=verify-full&a=1",
      },
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(
      ok.calls,
      new RegExp(`kustomize ${overlay.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    assert.equal(
      ok.applied,
      `image: "${image}"\nproject: "example-prod-project"\ndb: "postgresql://user@127.0.0.1:5432/db?sslmode=verify-full&a=1"\n`,
    );

    // Substitutes placeholders BEFORE kustomize runs so configMapGenerator hashes real values.
    writeFileSync(
      path.join(f.root, "deploy/account/account.env"),
      "OPENSTEER_CONTROL_PLANE_DATABASE_URL=@ACCOUNT_DATABASE_URL@\n",
    );
    const first = f.run(f.newer, {
      env: { ACCOUNT_DATABASE_URL: "postgresql://a@127.0.0.1:5432/db1" },
    });
    const second = f.run(f.newer, {
      env: { ACCOUNT_DATABASE_URL: "postgresql://b@127.0.0.1:5432/db2" },
    });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    const firstHash = first.applied.match(/^configMap: (account-env-[0-9a-f]+)$/m)?.[1];
    const secondHash = second.applied.match(/^configMap: (account-env-[0-9a-f]+)$/m)?.[1];
    assert.ok(firstHash && secondHash);
    assert.notEqual(firstHash, secondHash);
    assert.match(
      second.applied,
      /OPENSTEER_CONTROL_PLANE_DATABASE_URL=postgresql:\/\/b@127\.0\.0\.1:5432\/db2/,
    );
  } finally {
    f.cleanup();
  }
});

void test("binds Cloud SQL egress to one configured IPv4 address", () => {
  const f = fixture();
  try {
    writeFileSync(
      path.join(f.root, "deploy/account/network-policy.yaml"),
      'cidr: "@ACCOUNT_CLOUD_SQL_PRIVATE_IP@/32"\n',
    );
    const invalid = f.run(f.newer, { env: { ACCOUNT_CLOUD_SQL_PRIVATE_IP: "10.0.0.0/8" } });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /must be an IPv4 address/);
    assert.doesNotMatch(invalid.calls, /apply/);
    const valid = f.run(f.newer, { env: { ACCOUNT_CLOUD_SQL_PRIVATE_IP: "10.2.3.4" } });
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.applied, 'cidr: "10.2.3.4/32"\n');
  } finally {
    f.cleanup();
  }
});
