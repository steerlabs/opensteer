import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parseDocument } from "yaml";
import {
  execute,
  preflight,
  qualifiedPreflight,
  discover,
  unreleasedPaths,
} from "./release-plan.mjs";
const text = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
const doc = parseDocument(text, { uniqueKeys: true });
const workflow = doc.toJS();
// GitHub expressions used here are also JavaScript; a missing value renders empty.
const render = (template, context) =>
  String(template).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, body) =>
    String(runInNewContext(body, context) ?? ""),
  );
const format = (template, ...values) =>
  template.replace(/\{(\d+)\}/g, (_, index) => String(values[index]));
const greenMainPush = {
  conclusion: "success",
  event: "push",
  head_branch: "main",
  head_repository: { full_name: "steerlabs/opensteer" },
};
const auto = (runId, workflowRun = {}) => ({
  github: {
    event_name: "workflow_run",
    run_id: runId,
    repository: "steerlabs/opensteer",
    event: { workflow_run: { ...greenMainPush, ...workflowRun } },
  },
  inputs: {},
  needs: { preflight: { outputs: { channel: "beta" } } },
  format,
});
const dispatch = (channel, runId = 1) => ({
  github: {
    event_name: "workflow_dispatch",
    ref: "refs/heads/main",
    run_id: runId,
    repository: "steerlabs/opensteer",
    event: {},
  },
  inputs: { channel },
  needs: { preflight: { outputs: { channel: channel === "insider" ? "beta" : channel } } },
  format,
});
// GitHub's concurrency: a group runs one entry and keeps one waiting. A newer waiting entry
// cancels the older waiting one, and cancel-in-progress also cancels the running one.
function concurrency() {
  const groups = new Map();
  const cancelled = [];
  const enter = (name, cancelInProgress, id) => {
    const group = groups.get(name) ?? {};
    groups.set(name, group);
    if (group.pending) cancelled.push(group.pending);
    group.pending = undefined;
    if (group.running && cancelInProgress) cancelled.push(group.running);
    if (group.running && cancelInProgress) group.running = undefined;
    if (group.running) group.pending = id;
    else group.running = id;
  };
  const leave = (name, id) => {
    const group = groups.get(name);
    if (group?.running !== id) return;
    group.running = group.pending;
    group.pending = undefined;
  };
  const running = (name, id) => groups.get(name)?.running === id;
  // A release run enters the run-level group, then any group its jobs declare.
  const release = (id, context) => {
    const runGroup = render(workflow.concurrency.group, context);
    const live = () => running(runGroup, id) && !cancelled.includes(id);
    return {
      start: () => enter(runGroup, workflow.concurrency["cancel-in-progress"] === true, id),
      running: live,
      // Whether the job runs now; a job that waits or was cancelled does not.
      job: (name, matrix = {}) => {
        if (!live()) return false;
        const declared = workflow.jobs[name].concurrency;
        if (!declared) return true;
        const group = render(declared.group, { ...context, matrix });
        const job = `${id}:${name}`;
        enter(group, render(declared["cancel-in-progress"], context) === "true", job);
        return running(group, job);
      },
      finish: () => leave(runGroup, id),
    };
  };
  return { release, cancelled };
}
test("only green main push CI and explicit dispatch can release", () => {
  assert.deepEqual(doc.errors, []);
  assert.deepEqual(doc.warnings, []);
  assert.deepEqual(Object.keys(workflow.on).sort(), ["workflow_dispatch", "workflow_run"]);
  assert.deepEqual(workflow.on.workflow_run, {
    workflows: ["CI"],
    types: ["completed"],
    branches: ["main"],
  });
  assert.equal(workflow.on.push, undefined);
  assert.equal(workflow.on.schedule, undefined);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.channel.options, [
    "insider",
    "stable",
    "preview",
  ]);
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.default, false);
  assert.ok(workflow.on.workflow_dispatch.inputs.insider_tag);
  const ci = parseDocument(
    readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8"),
  ).toJS();
  assert.equal(ci.name, "CI");
  const preflight = workflow.jobs.preflight;
  assert.equal(
    preflight.steps.find((step) => step.id === "resolve").env.SOURCE_SHA,
    "${{ github.event.workflow_run.head_sha }}",
  );
  const run = {
    conclusion: "success",
    event: "push",
    head_branch: "main",
    head_repository: { full_name: "steerlabs/opensteer" },
  };
  const starts = (event_name, workflow_run, repository = "steerlabs/opensteer") =>
    Boolean(
      runInNewContext(preflight.if, {
        github: { repository, event_name, ref: "refs/heads/main", event: { workflow_run } },
      }),
    );
  assert.equal(starts("workflow_dispatch"), true);
  for (const ref of ["refs/heads/other", "refs/tags/main", "refs/tags/v1.2.4-insider"]) {
    for (const channel of ["insider", "stable", "preview"]) {
      const context = dispatch(channel);
      context.github.ref = ref;
      assert.equal(runInNewContext(preflight.if, context), false);
      assert.equal(render(workflow.concurrency.group, context), "release-desktop-ignored-1");
    }
  }
  assert.equal(preflight.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(preflight.outputs.tooling_sha, "${{ steps.resolve.outputs.tooling_sha }}");
  assert.equal(starts("workflow_dispatch", undefined, "someone/fork"), false);
  assert.equal(starts("workflow_run", run), true);
  assert.equal(starts("workflow_run", run, "someone/fork"), false);
  for (const mutation of [
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: "skipped" },
    { event: "pull_request" },
    { event: "schedule" },
    { event: "workflow_dispatch" },
    { head_branch: "other" },
    { head_repository: { full_name: "someone/fork" } },
  ])
    assert.equal(starts("workflow_run", { ...run, ...mutation }), false, JSON.stringify(mutation));
});
test("insider runs, automatic or dispatched, run one at a time and nothing cancels a started one", () => {
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(render(workflow.concurrency.group, auto(1)), "release-desktop-insider");
  assert.equal(render(workflow.concurrency.group, auto(2)), "release-desktop-insider");
  assert.equal(render(workflow.concurrency.group, dispatch("insider")), "release-desktop-insider");
  assert.equal(render(workflow.concurrency.group, dispatch("stable")), "release-desktop-stable");
  // A job-level group would also drop a waiting job, so the run-level queue is the only one.
  assert.deepEqual(
    Object.keys(workflow.jobs).filter((name) => workflow.jobs[name].concurrency),
    [],
  );
});
test("a CI completion that cannot release never replaces a release waiting in the queue", () => {
  const preflight = workflow.jobs.preflight;
  for (const mutation of [
    {},
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: "skipped" },
    { event: "pull_request" },
    { event: "schedule" },
    { event: "workflow_dispatch" },
    { head_branch: "other" },
    { head_repository: { full_name: "someone/fork" } },
  ]) {
    const context = auto(3, mutation);
    const group = render(workflow.concurrency.group, context);
    // The queue admits exactly the runs whose preflight starts.
    assert.equal(
      group === "release-desktop-insider",
      Boolean(runInNewContext(preflight.if, context)),
      JSON.stringify(mutation),
    );
    if (group === "release-desktop-insider") continue;
    assert.notEqual(group, render(workflow.concurrency.group, auto(4, mutation)));
    const github = concurrency();
    const releasing = github.release("releasing", auto(1));
    const waiting = github.release("waiting", auto(2));
    releasing.start();
    waiting.start();
    github.release("ignored", context).start();
    assert.deepEqual(github.cancelled, [], JSON.stringify(mutation));
    releasing.finish();
    assert.equal(waiting.running(), true, JSON.stringify(mutation));
  }
});
test("an older automatic run never cancels, overtakes or publishes over a newer one", () => {
  // The older commit's run passed preflight and stalled in discovery; meanwhile the newer
  // commit's run started, and then the older one reached its build.
  const github = concurrency();
  const older = github.release("older", auto(1));
  const newer = github.release("newer", auto(2));
  const builds = [];
  older.start();
  newer.start();
  if (newer.job("build")) builds.push("newer");
  if (older.job("build")) builds.push("older");
  assert.deepEqual(github.cancelled, []);
  assert.equal(newer.running(), false);
  // The newer run builds only once the older one has published and left the queue.
  older.finish();
  if (newer.job("build")) builds.push("newer");
  assert.deepEqual(builds, ["older", "newer"]);
  assert.deepEqual(github.cancelled, []);
});
test("an automatic run and a dispatched insider for the same commit never build or draft at once", () => {
  for (const automaticFirst of [true, false]) {
    const github = concurrency();
    const automatic = github.release("automatic", auto(1));
    const manual = github.release("manual", dispatch("insider", 2));
    const [first, second] = automaticFirst ? [automatic, manual] : [manual, automatic];
    first.start();
    second.start();
    // Both runs could otherwise discover no release, then build and draft different bytes.
    assert.equal(first.job("discover"), true);
    assert.equal(second.job("discover"), false);
    assert.equal(first.job("build") && first.job("draft"), true);
    assert.equal(second.job("build"), false);
    first.finish();
    assert.equal(second.running(), true);
    assert.deepEqual(github.cancelled, []);
  }
  // The second run then finds the first one's draft and reuses it, or skips its publication.
  const f = fixture({ publishedInsider: false });
  try {
    f.state.releases = [{ ...published(f.source), draft: true }];
    assert.deepEqual(discover(f.source, f.run, f.root), { skip: false, reuse: true });
    const needs = {
      preflight: { outputs: { channel: "beta", windows: "true" } },
      discover: { result: "success", outputs: { reuse: "true", skip: "false" } },
      build: { result: "skipped" },
      "agent-phone": { result: "skipped" },
      "build-windows": { result: "skipped" },
      draft: { result: "skipped" },
      account: { result: "success" },
    };
    const enabled = (job) =>
      Boolean(
        runInNewContext(workflow.jobs[job].if.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
          ...auto(1),
          needs,
          cancelled: () => false,
        }),
      );
    assert.equal(enabled("build"), false);
    assert.equal(enabled("agent-phone"), false);
    assert.equal(enabled("build-windows"), false);
    assert.equal(enabled("draft"), false);
    assert.equal(enabled("publish-insider"), true);
    f.state.releases = [published(f.source)];
    assert.deepEqual(discover(f.source, f.run, f.root), { skip: true, reuse: false });
  } finally {
    f.close();
  }
});
test("read-only preflight, secret-free discovery and only stable publication approval", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.doesNotMatch(text, /pull_request_target|OPENSTEER_DESKTOP_UPDATE_/);
  // The one local action comes with the checked-out source, and pins what it uses in turn.
  const pinned = /^[\w-]+\/[\w-]+(?:\/[\w-]+)*@[a-f0-9]{40}$/;
  const setup = parseDocument(
    readFileSync(new URL("../actions/ci-setup/action.yml", import.meta.url), "utf8"),
  ).toJS();
  for (const { uses } of setup.runs.steps) if (uses) assert.match(uses, pinned);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(
      job["runs-on"],
      {
        build: "macos-26",
        promote: "macos-26",
        "build-windows": "windows-2025",
      }[name] ?? "ubuntu-latest",
    );
    assert.deepEqual(job.permissions ?? workflow.permissions, {
      contents: ["discover", "draft", "publish-insider", "publish-stable"].includes(name)
        ? "write"
        : "read",
      ...(["preflight", "build", "build-windows", "home-publish"].includes(name)
        ? { actions: "read" }
        : {}),
      // Account and Windows signing federate the run's identity; neither holds a secret.
      ...(["account", "build-windows"].includes(name) ? { "id-token": "write" } : {}),
      ...(name === "home-publish" ? { packages: "write" } : {}),
    });
    assert.equal(
      job.environment,
      {
        build: "release",
        "agent-phone": "release",
        "build-windows": "release",
        "publish-stable": "publish",
        account: "account",
      }[name],
    );
    for (const step of job.steps) {
      if (step.uses && step.uses !== "./.github/actions/ci-setup") assert.match(step.uses, pinned);
      if (step.uses?.startsWith("actions/checkout@"))
        assert.equal(step.with["persist-credentials"], false);
      if (JSON.stringify(step).includes("secrets.") && name !== "build") {
        // One step holds the Agent Phone's key, and removes it as it ends.
        if (name === "agent-phone") {
          assert.equal(step.name, "Build signed Agent Phone");
          assert.deepEqual(step.env, {
            KEYSTORE_BASE64: "${{ secrets.OPENSTEER_AGENT_PHONE_KEYSTORE_BASE64 }}",
            OPENSTEER_AGENT_PHONE_KEYSTORE_PASSWORD:
              "${{ secrets.OPENSTEER_AGENT_PHONE_KEYSTORE_PASSWORD }}",
            OPENSTEER_AGENT_PHONE_KEY_PASSWORD:
              "${{ secrets.OPENSTEER_AGENT_PHONE_KEYSTORE_PASSWORD }}",
            OPENSTEER_AGENT_PHONE_KEY_ALIAS: "${{ vars.OPENSTEER_AGENT_PHONE_KEY_ALIAS }}",
            OPENSTEER_AGENT_PHONE_KEYSTORE: "${{ runner.temp }}/release-keys/phone.keystore",
          });
          assert.match(step.run, /umask 077/);
          assert.match(step.run, /trap 'rm -f "\$OPENSTEER_AGENT_PHONE_KEYSTORE"' EXIT/);
          assert.match(step.run, /pnpm build:agent-phone --release\n$/);
          continue;
        }
        assert.equal(name, "account");
        assert.deepEqual(step, {
          name: "Release the Account image",
          env: { ACCOUNT_EXTENSION_CONFIG: "${{ secrets.ACCOUNT_EXTENSION_CONFIG }}" },
          run: 'bash .github/scripts/deploy-account.sh --release "$SHA"',
        });
      }
      assert.doesNotMatch(step.run ?? "", /\$\{\{\s*(inputs\.|github\.ref)/);
    }
    if (name !== "agent-phone") assert.doesNotMatch(JSON.stringify(job), /AGENT_PHONE_KEY/, name);
  }
  assert.equal(workflow.jobs.discover.needs, "preflight");
  // A Beta must never reach people before the Account service it may depend on.
  assert.ok(workflow.jobs["publish-insider"].needs.includes("account"));
  assert.match(workflow.jobs.account.if, /channel == 'beta'/);
  const account = workflow.jobs.account;
  assert.equal(
    account.env.OPENSTEER_ACCOUNT_COOKIE_STAGE,
    "${{ vars.OPENSTEER_ACCOUNT_COOKIE_STAGE }}",
  );
  assert.equal(account.env.SHA, "${{ needs.preflight.outputs.sha }}");
  assert.equal(account.env.VERSION, "${{ needs.preflight.outputs.version }}");
  const stamp = account.steps.findIndex((step) => step.run?.includes("stampReleaseVersion"));
  const deploy = account.steps.findIndex((step) => step.env?.ACCOUNT_EXTENSION_CONFIG);
  assert.ok(stamp >= 0 && stamp < deploy);
  assert.ok(workflow.jobs.build.needs.includes("discover"));
  assert.match(
    workflow.jobs.build.steps.find((step) => step.run?.includes("stampReleaseVersion")).run,
    /release-version.cjs/,
  );
  const checkout = workflow.jobs.build.steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with.ref, "${{ needs.preflight.outputs.sha }}");
  const names = [...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
  assert.equal(names.filter((name) => name === "ACCOUNT_EXTENSION_CONFIG").length, 1);
  assert.deepEqual(
    [...new Set(names)].sort(),
    [
      "ACCOUNT_EXTENSION_CONFIG",
      "APPLE_API_ISSUER",
      "APPLE_API_KEY_ID",
      "APPLE_API_KEY_P8",
      "CSC_KEY_PASSWORD",
      "CSC_LINK",
      "MACOS_PASSWORDS_PROVISIONING_PROFILE_BASE64",
      "OPENSTEER_AGENT_PHONE_KEYSTORE_BASE64",
      "OPENSTEER_AGENT_PHONE_KEYSTORE_PASSWORD",
    ].sort(),
  );
  const signing = workflow.jobs.build.steps.find(
    (step) => step.name === "Sign, notarize and staple desktop",
  );
  assert.match(signing.run, /::add-mask::/);
  assert.match(signing.run, /umask 077/);
  assert.match(
    workflow.jobs.build.steps.find((step) => step.name === "Delete signing material").if,
    /always/,
  );
});
test("observer preflight fails before signing and persists one interpreter for launch tooling", () => {
  const steps = workflow.jobs.build.steps;
  const probe = steps.findIndex((step) => step.name === "Probe launch observer");
  assert.ok(probe > steps.findIndex((step) => step.name === "Install launch tooling"));
  assert.ok(probe < steps.findIndex((step) => step.name === "Sign, notarize and staple desktop"));
  assert.equal(steps[probe]["timeout-minutes"], 1);
  assert.match(steps[probe].run, /smoke-desktop-release-python.ts/);
  // Job env cannot read the runner context (GitHub rejects the whole workflow), so a
  // step exports the path before signing.
  for (const [name, value] of Object.entries(workflow.jobs.build.env ?? {}))
    assert.doesNotMatch(String(value), /\$\{\{\s*runner\./, name);
  const locate = steps.findIndex((step) => step.name === "Locate release phase timings");
  assert.match(
    steps[locate].run,
    /OPENSTEER_RELEASE_TIMING_FILE=\$RUNNER_TEMP\/release-timing\.jsonl.*GITHUB_ENV/,
  );
  assert.ok(locate < steps.findIndex((step) => step.name === "Sign, notarize and staple desktop"));
  assert.equal(workflow.jobs.build.env.OPENSTEER_MAC_SIGN_TIMINGS, "1");
  const timing = steps.find((step) => step.name === "Release phase timings");
  assert.equal(timing.if, "always()");
  assert.equal(timing.with.path, "${{ runner.temp }}/release-timing.jsonl");
});

test("directory packaging keeps notarization and the final public archive and verification gates", () => {
  const packaging = readFileSync(
    new URL("../../apps/desktop/scripts/package-macos.ts", import.meta.url),
    "utf8",
  );
  assert.match(packaging, /"--mac",\s*"--dir"/);
  assert.doesNotMatch(packaging, /deferNotarization \? \["--dir"/);
  assert.doesNotMatch(JSON.stringify(workflow.jobs.build), /DEFER_NOTARIZATION/);
  const config = parseDocument(
    readFileSync(new URL("../../apps/desktop/electron-builder.base.yml", import.meta.url), "utf8"),
  ).toJS();
  assert.equal(config.mac.notarize, true);
  assert.equal(config.mac.hardenedRuntime, true);
  assert.match(packaging, /"--deep",\s*"--strict"/);
  assert.match(packaging, /"stapler", "validate"/);
  assert.match(packaging, /"--assess"/);
  const verify = workflow.jobs.build.steps.find(
    (step) => step.name === "Verify and prepare exact release bytes",
  ).run;
  assert.match(verify, /xcrun stapler validate "\$app"/);
  assert.match(verify, /spctl -a -vv -t exec "\$app"/);
  assert.match(
    verify,
    /ditto -c -k --sequesterRsrc --keepParent "\$app" "\$RUNNER_TEMP\/Opensteer.zip"/,
  );
  // The archive is rewritten before `prepare` checks it, so what ships is what was verified.
  assert.match(
    workflow.jobs.build.steps.find((step) => step.name === "Prepare checked release bytes").run,
    /desktop-update-archive\.ts "\$RUNNER_TEMP\/Opensteer\.zip"\n[^]*prepare [^]*--app-zip "\$RUNNER_TEMP\/Opensteer\.zip"/,
  );
});
test("signing puts its ephemeral keychain on the user search list before building", () => {
  const run = workflow.jobs.build.steps.find(
    (step) => step.name === "Sign, notarize and staple desktop",
  ).run;
  const added = run.indexOf('security list-keychains -d user -s "$keychain"');
  assert.ok(added >= 0, "codesign --keychain needs the keychain on the search list on macOS 15");
  const imported = run.indexOf("security import");
  assert.ok(imported >= 0);
  assert.ok(imported < added);
  assert.ok(added < run.indexOf("pnpm desktop:build-release"));
  assert.match(
    workflow.jobs.build.steps.find((step) => step.name === "Delete signing material").run,
    /security delete-keychain "\$keychain"/,
  );
});
test("signing material is removed before verification and again when the job ends", () => {
  const steps = workflow.jobs.build.steps;
  const signed = steps.findIndex((step) => step.name === "Sign, notarize and staple desktop");
  const cleanup = steps[signed + 1];
  assert.equal(cleanup.if, "always()");
  assert.match(cleanup.run, /security delete-keychain "\$keychain"/);
  assert.match(cleanup.run, /rm -rf "\$RUNNER_TEMP\/release-keys"/);
  assert.equal(steps[signed + 2].name, "Verify and prepare exact release bytes");
  assert.doesNotMatch(JSON.stringify(steps.slice(signed + 2, -1)), /release-keys|secrets\./);
  assert.equal(steps.at(-1).if, "always()");
  assert.equal(steps.at(-1).run, cleanup.run);
});
test("the macOS build installs the Go toolchain every bundled Go module needs before building", () => {
  const steps = workflow.jobs.build.steps;
  const setupGo = steps.findIndex((step) => step.uses?.startsWith("actions/setup-go@"));
  assert.ok(setupGo >= 0, "the desktop build compiles Go helpers, so it must install Go");
  const build = steps.findIndex((step) => step.name === "Sign, notarize and staple desktop");
  assert.ok(setupGo < build);
  const root = new URL("../../", import.meta.url);
  const modules = execFileSync("git", ["ls-files", "*go.mod"], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  assert.ok(modules.length > 0);
  const { with: options } = steps[setupGo];
  assert.ok(modules.includes(options["go-version-file"]));
  const goVersion = (file) => readFileSync(new URL(file, root), "utf8").match(/^go (\S+)$/m)?.[1];
  for (const module of modules) {
    assert.equal(goVersion(module), goVersion(options["go-version-file"]), module);
    assert.ok(options["cache-dependency-path"].split("\n").includes(module), module);
  }
});
function fixture({ publishedInsider = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "release-plan-"));
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Release Test");
  git("config", "user.email", "release@opensteer.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  git("add", ".");
  git("commit", "-m", "base");
  writeFileSync(path.join(root, "change"), "first");
  git("add", ".");
  git("commit", "-m", "first");
  const sha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", sha);
  // A local tag stands for a published release (see ls-remote below).
  if (publishedInsider) git("tag", "--no-sign", "v1.2.4-insider");
  const source = {
    sha,
    tooling_sha: sha,
    version: "1.2.4",
    channel: "beta",
    tag: "v1.2.4-insider",
    windows: "true",
  };
  const state = {
    releases: [],
    manifest: {
      launchCheck: "passed",
      sourceSha: sha,
      version: source.version,
      channel: "beta",
      tag: source.tag,
      platforms: ["mac-arm64", "win-x64"],
    },
    runs: [
      {
        id: 42,
        run_number: 7,
        head_sha: sha,
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
      },
    ],
    fullRuns: [
      {
        id: 43,
        run_number: 8,
        head_sha: sha,
        head_branch: "main",
        event: "schedule",
        status: "completed",
        conclusion: "success",
      },
    ],
    jobs: [{ name: "Check", status: "completed", conclusion: "success" }],
    fullJobs: [{ name: "Check", status: "completed", conclusion: "success" }],
    fullQueries: 0,
    // Tags published on GitHub after this checkout last fetched its tags.
    remoteTags: {},
  };
  const releases = () =>
    state.releases.filter(
      (item) => !item.draft || workflow.jobs.discover.permissions.contents === "write",
    );
  // GitHub filters runs by these parameters and lists them newest first.
  const listRuns = (url, runs) => {
    const query = new URL(url, "https://api.github.com/").searchParams;
    const field = { branch: "head_branch" };
    return runs
      .filter((item) =>
        ["head_sha", "branch", "event", "status"].every(
          (key) => !query.has(key) || item[field[key] ?? key] === query.get(key),
        ),
      )
      .sort((a, b) => b.run_number - a.run_number)
      .slice(0, Number(query.get("per_page") ?? 30));
  };
  const run = (exe, args) => {
    if (exe === "git") {
      if (args[0] === "fetch") {
        // Only a fetch that names a tag brings one published since the checkout.
        const tag = /^refs\/tags\/([^:]+):refs\/tags\/\1$/u.exec(args.at(-1))?.[1];
        if (tag && state.remoteTags[tag]) git("tag", "--no-sign", tag, state.remoteTags[tag]);
        if (tag) delete state.remoteTags[tag];
        return "";
      }
      // Only a published release has its tag, which this repository's tags stand for.
      if (args[0] === "ls-remote")
        return [
          git("for-each-ref", "--format=%(objectname)%09%(refname)", args.at(-1)),
          ...Object.entries(state.remoteTags).map(([tag, sha]) => `${sha}\trefs/tags/${tag}`),
        ]
          .filter(Boolean)
          .join("\n");
      return git(...args);
    }
    assert.equal(exe, "gh");
    if (state.apiFailure) throw Error("API unavailable");
    if (args[0] === "release") {
      writeFileSync(
        path.join(args[args.indexOf("--dir") + 1], "release.json"),
        JSON.stringify(state.manifest),
      );
      return "";
    }
    if (args[1] === "graphql") {
      const tag = args.find((arg) => arg.startsWith("tag=")).slice("tag=".length);
      return String(releases().find((item) => item.tag_name === tag)?.id ?? "");
    }
    const url = args.at(-1);
    const paged = args.includes("--paginate");
    // Releases and main's CI runs grow with every push; a whole one outgrows any buffer.
    if (paged) assert.match(url, /[?&]head_sha=|\/actions\/runs\/\d+\/jobs\?/, `paged ${url}`);
    if (url.includes("/actions/workflows/ci.yml/runs?")) {
      const push = url.includes("event=push");
      if (!push) state.fullQueries++;
      const runs = listRuns(url, push ? state.runs : state.fullRuns);
      return JSON.stringify(paged ? [{ workflow_runs: runs }] : { workflow_runs: runs });
    }
    if (url.includes("/actions/runs/43/jobs?")) return JSON.stringify([{ jobs: state.fullJobs }]);
    if (/\/actions\/runs\/\d+\/jobs\?/.test(url)) return JSON.stringify([{ jobs: state.jobs }]);
    const id = Number(/\/releases\/(\d+)$/.exec(url)?.[1]);
    const release = releases().find((item) => item.id === id);
    if (!release) throw Error(`gh: Not Found (HTTP 404): ${url}`);
    return JSON.stringify(release);
  };
  return {
    root,
    git,
    // Main when the release run started (github.sha).
    main: () => git("rev-parse", "refs/remotes/origin/main"),
    // The CI completion of this source started an automatic release.
    automatic: () => ({
      root,
      event: "workflow_run",
      mainSha: git("rev-parse", "refs/remotes/origin/main"),
      sourceSha: sha,
    }),
    source,
    state,
    run,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
function published(source) {
  return {
    id: 1,
    tag_name: source.tag,
    target_commitish: source.sha,
    immutable: true,
    draft: false,
    prerelease: true,
    published_at: "2026-10-30T00:00:00Z",
  };
}
test("automatic insiders take the green CI's exact SHA, manual ones resolve main; both derive the version", () => {
  const f = fixture({ publishedInsider: false });
  try {
    assert.deepEqual(preflight(f.automatic(), f.run), f.source);
    assert.deepEqual(
      preflight({ root: f.root, event: "workflow_dispatch", channel: "insider" }, f.run),
      f.source,
    );
  } finally {
    f.close();
  }
});
test("CI completing red, rerun green, or out of order releases main's newest green commit", () => {
  const f = fixture({ publishedInsider: false });
  try {
    const automatic = (sourceSha = f.source.sha, mainSha = f.main()) =>
      preflight({ root: f.root, event: "workflow_run", sourceSha, mainSha }, f.run);
    const valid = f.state.runs[0];
    // A rerun keeps its run id and number; GitHub reports its latest attempt.
    f.state.runs = [{ ...valid, conclusion: "failure" }];
    assert.throws(() => automatic(), /must succeed/);
    f.state.runs = [{ ...valid, run_attempt: 2 }];
    assert.deepEqual(automatic(), f.source);
    assert.throws(() => automatic(""), /exact SHA/);
    assert.throws(() => automatic(f.source.sha, ""), /main commit/);
    assert.throws(() => automatic("b".repeat(40)));
    // Main moved on while this commit's CI ran; a newer commit takes over only once green.
    writeFileSync(path.join(f.root, "change"), "second");
    f.git("commit", "-am", "second");
    const newer = f.git("rev-parse", "HEAD");
    f.git("update-ref", "refs/remotes/origin/main", newer);
    const newerRun = { ...valid, id: 44, run_number: 8, head_sha: newer };
    for (const runs of [
      [{ ...newerRun, status: "in_progress", conclusion: null }],
      [{ ...newerRun, conclusion: "failure" }],
      [{ ...newerRun, conclusion: "cancelled" }],
      [{ ...newerRun, event: "pull_request" }],
      [{ ...newerRun, head_branch: "other" }],
      // Its newest CI run decides, not an older green one.
      [newerRun, { ...newerRun, id: 46, run_number: 9, conclusion: "failure" }],
    ]) {
      f.state.runs = [valid, ...runs];
      assert.deepEqual(automatic(), { ...f.source, tooling_sha: newer }, JSON.stringify(runs));
    }
    // The newer commit went green: whichever of the two runs starts releases it.
    const newerSource = {
      sha: newer,
      tooling_sha: newer,
      version: "1.2.5",
      channel: "beta",
      tag: "v1.2.5-insider",
      windows: "true",
    };
    f.state.runs = [valid, newerRun];
    assert.deepEqual(automatic(), newerSource);
    assert.deepEqual(automatic(newer), newerSource);
    // Never past main as it stood when the run started, whose tooling drafts and publishes.
    assert.deepEqual(automatic(f.source.sha, f.source.sha), f.source);
    // An older green commit never replaces a newer one.
    f.state.runs = [
      { ...valid, id: 42, run_number: 9, head_sha: newer },
      { ...valid, id: 45, run_number: 10, head_sha: f.git("rev-parse", "HEAD~2") },
    ];
    assert.deepEqual(automatic(newer), newerSource);
    // A source off first-parent main never releases.
    f.git("switch", "-c", "side", "HEAD~1");
    writeFileSync(path.join(f.root, "change"), "side");
    f.git("commit", "-am", "side");
    const side = f.git("rev-parse", "HEAD");
    f.state.runs = [{ ...valid, head_sha: side }];
    assert.throws(() => automatic(side), /first-parent main/);
    assert.throws(() => automatic(side, side), /tooling must be on first-parent main/);
    // Even a merged side commit can never supply privileged tooling for a valid source.
    f.git("switch", "main");
    f.git("merge", "--no-ff", "-s", "ours", "side", "-m", "merge side");
    f.git("update-ref", "refs/remotes/origin/main", "HEAD");
    f.state.runs = [valid];
    assert.throws(() => automatic(f.source.sha, side), /tooling must be on first-parent main/);
  } finally {
    f.close();
  }
});
test("the run that replaced a newer commit's waiting release releases that newer commit", () => {
  const f = fixture({ publishedInsider: false });
  try {
    const older = f.source.sha;
    writeFileSync(path.join(f.root, "change"), "second");
    f.git("commit", "-am", "second");
    const newer = f.git("rev-parse", "HEAD");
    f.git("update-ref", "refs/remotes/origin/main", newer);
    f.state.runs = [
      f.state.runs[0],
      { ...f.state.runs[0], id: 44, run_number: 8, head_sha: newer },
    ];
    // The newer commit's CI completed first, then the older one's: the older commit's run
    // replaced the newer one's in the queue.
    const github = concurrency();
    github.release("releasing", auto(1)).start();
    github.release("newer", auto(2)).start();
    const survivor = github.release("older", auto(3));
    survivor.start();
    assert.deepEqual(github.cancelled, ["newer"]);
    assert.deepEqual(
      preflight({ root: f.root, event: "workflow_run", sourceSha: older, mainSha: newer }, f.run),
      {
        sha: newer,
        tooling_sha: newer,
        version: "1.2.5",
        channel: "beta",
        tag: "v1.2.5-insider",
        windows: "true",
      },
    );
  } finally {
    f.close();
  }
});
test("an insider published while preflight runs is fetched before it is compared", () => {
  const f = fixture({ publishedInsider: false });
  try {
    // Another release published this commit after the checkout fetched its tags.
    f.state.remoteTags = { "v1.2.4-insider": f.source.sha };
    assert.deepEqual(preflight(f.automatic(), f.run), {
      ...f.source,
      superseded: true,
      supersededBy: "v1.2.4-insider",
    });
    assert.equal(f.git("rev-parse", "v1.2.4-insider^{commit}"), f.source.sha);
  } finally {
    f.close();
  }
});
test("a commit whose releasable files a published insider already holds does not release again", () => {
  const f = fixture();
  try {
    const automatic = (sourceSha) =>
      preflight({ root: f.root, event: "workflow_run", mainSha: sourceSha, sourceSha }, f.run);
    const valid = f.state.runs[0];
    assert.deepEqual(automatic(f.source.sha), {
      ...f.source,
      superseded: true,
      supersededBy: "v1.2.4-insider",
    });
    const commit = (files, message) => {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(f.root, file)), { recursive: true });
        writeFileSync(path.join(f.root, file), text);
      }
      f.git("add", ".");
      f.git("commit", "-m", message);
      const sha = f.git("rev-parse", "HEAD");
      f.git("update-ref", "refs/remotes/origin/main", sha);
      f.state.runs = [{ ...valid, head_sha: sha }];
      return sha;
    };
    const docs = commit(
      { "docs/guide.md": "guide", ".github/workflows/ci.yml": "name: CI", "README.md": "readme" },
      "docs and CI",
    );
    assert.deepEqual(automatic(docs), {
      sha: docs,
      tooling_sha: docs,
      version: "1.2.5",
      channel: "beta",
      tag: "v1.2.5-insider",
      windows: "true",
      superseded: true,
      supersededBy: "v1.2.4-insider",
    });
    // Skill and notice Markdown ship in the app, so only listed documentation is excluded.
    const skill = commit({ "apps/runner/agent-skills/a/SKILL.md": "skill" }, "skill");
    assert.equal(automatic(skill).superseded, undefined);
    // Code since the newest published insider releases, together with any documentation.
    f.git("tag", "--no-sign", "v1.2.6-insider", skill);
    const code = commit({ change: "code", "docs/guide.md": "more" }, "code");
    assert.deepEqual(automatic(code), {
      sha: code,
      tooling_sha: code,
      version: "1.2.7",
      channel: "beta",
      tag: "v1.2.7-insider",
      windows: "true",
    });
  } finally {
    f.close();
  }
});
test("stable promotes the exact published insider source and version, even after main advances", () => {
  const f = fixture();
  try {
    f.state.releases = [published(f.source)];
    writeFileSync(path.join(f.root, "change"), "second");
    f.git("commit", "-am", "second");
    f.git("update-ref", "refs/remotes/origin/main", f.git("rev-parse", "HEAD"));
    assert.deepEqual(
      preflight(
        { root: f.root, event: "workflow_dispatch", channel: "stable", insiderTag: f.source.tag },
        f.run,
      ),
      { ...f.source, tooling_sha: f.main(), channel: "stable", tag: "desktop-v1.2.4" },
    );
    for (const mutation of [
      { immutable: false },
      { draft: true },
      { prerelease: false },
      { target_commitish: "b".repeat(40) },
    ]) {
      f.state.releases = [{ ...published(f.source), ...mutation }];
      assert.throws(() =>
        preflight({ root: f.root, channel: "stable", insiderTag: f.source.tag }, f.run),
      );
    }
    f.state.releases = [published(f.source)];
    for (const mutation of [
      { sourceSha: "b".repeat(40) },
      { version: "1.2.5" },
      { channel: "stable" },
      { tag: "v1.2.5-insider" },
    ]) {
      f.state.manifest = { sourceSha: f.source.sha, ...f.source, ...mutation };
      assert.throws(() =>
        preflight({ root: f.root, channel: "stable", insiderTag: f.source.tag }, f.run),
      );
    }
    assert.throws(() => preflight({ root: f.root, channel: "stable", insiderTag: "" }, f.run));
  } finally {
    f.close();
  }
});
test("stable also needs the latest completed green full CI including its source on first-parent main", () => {
  const f = fixture();
  try {
    f.state.releases = [published(f.source)];
    const options = { root: f.root, channel: "stable", insiderTag: f.source.tag };
    const full = f.state.fullRuns[0];
    const message = new RegExp(`stable needs a green full CI run that includes ${f.source.sha}`);
    for (const mutation of [
      { conclusion: "failure" },
      { head_sha: f.git("rev-parse", "HEAD^") },
      { head_sha: "b".repeat(40) },
      { head_branch: "other" },
      { event: "push" },
      { event: "pull_request" },
      { status: "in_progress" },
      { id: "43" },
    ]) {
      f.state.fullRuns = [{ ...full, ...mutation }];
      assert.throws(() => preflight(options, f.run), message);
    }
    f.state.fullRuns = [];
    assert.throws(() => preflight(options, f.run), {
      message: `stable needs a green full CI run that includes ${f.source.sha}; dispatch a full CI run on main (gh workflow run ci.yml --ref main) or wait for the scheduled run`,
    });
    // Do not fall back to an older green full run when the latest completed one failed.
    f.state.fullRuns = [full, { ...full, run_number: 9, conclusion: "failure" }];
    assert.throws(() => preflight(options, f.run), message);
    f.state.fullRuns = [full];
    const job = f.state.fullJobs[0];
    for (const jobs of [[], [{ ...job, conclusion: "failure" }], [{ ...job, status: "queued" }]]) {
      f.state.fullJobs = jobs;
      assert.throws(() => preflight(options, f.run), message);
    }
    f.state.fullJobs = [job];
    // Equal and later full-run sources both qualify; incomplete newer runs are ignored.
    assert.equal(preflight(options, f.run).sha, f.source.sha);
    writeFileSync(path.join(f.root, "change"), "later main");
    f.git("commit", "-am", "later main");
    const later = f.git("rev-parse", "HEAD");
    f.git("update-ref", "refs/remotes/origin/main", later);
    for (const event of ["schedule", "workflow_dispatch"]) {
      f.state.fullRuns = [
        { ...full, run_number: 10, status: "in_progress" },
        { ...full, run_number: 9, head_sha: later, event },
      ];
      assert.equal(preflight(options, f.run).sha, f.source.sha);
    }
    // A descendant off main is not a full qualification of first-parent main.
    f.git("switch", "-c", "side");
    writeFileSync(path.join(f.root, "change"), "side");
    f.git("commit", "-am", "side");
    f.state.fullRuns = [{ ...full, head_sha: f.git("rev-parse", "HEAD") }];
    assert.throws(() => preflight(options, f.run), message);
  } finally {
    f.close();
  }
});
test("insiders never query full CI, even when the newest full run failed or is absent", () => {
  const f = fixture({ publishedInsider: false });
  try {
    f.state.fullRuns[0].conclusion = "failure";
    assert.deepEqual(preflight(f.automatic(), f.run), f.source);
    f.state.fullRuns = [];
    assert.deepEqual(preflight({ root: f.root, channel: "insider" }, f.run), f.source);
    assert.equal(f.state.fullQueries, 0);
  } finally {
    f.close();
  }
});
test("stable cannot bypass full CI after waiting for its exact-SHA push Check", async () => {
  const f = fixture();
  try {
    f.state.releases = [published(f.source)];
    f.state.runs[0].status = "in_progress";
    f.state.fullRuns = [];
    let clock = 0;
    await assert.rejects(
      qualifiedPreflight({ root: f.root, channel: "stable", insiderTag: f.source.tag }, f.run, {
        now: () => clock,
        timeoutMs: 30,
        sleep: async (milliseconds) => {
          clock += milliseconds;
          f.state.runs[0].status = "completed";
        },
      }),
      /stable needs a green full CI run/,
    );
  } finally {
    f.close();
  }
});
test("stable refreshes main for a full run completed after its initial fetch without moving the release source", async () => {
  const f = fixture();
  const upstream = mkdtempSync(path.join(tmpdir(), "release-main-upstream-"));
  try {
    f.git("clone", "--no-hardlinks", f.root, upstream);
    const upstreamGit = (...args) => f.git("-C", upstream, ...args);
    upstreamGit("config", "user.name", "Release Test");
    upstreamGit("config", "user.email", "release@opensteer.invalid");
    upstreamGit("config", "commit.gpgsign", "false");
    f.git("remote", "add", "origin", upstream);
    f.state.releases = [published(f.source)];
    f.state.runs[0].status = "in_progress";
    let clock = 0;
    let fetches = 0;
    let later;
    const run = (exe, args) => {
      if (exe === "git" && args[0] === "fetch") {
        fetches++;
        return f.git(...args);
      }
      return f.run(exe, args);
    };
    const result = await qualifiedPreflight(
      { root: f.root, channel: "stable", insiderTag: f.source.tag },
      run,
      {
        now: () => clock,
        timeoutMs: 30,
        sleep: async (milliseconds) => {
          clock += milliseconds;
          writeFileSync(path.join(upstream, "change"), "new main during push CI");
          upstreamGit("commit", "-am", "new main during push CI");
          later = upstreamGit("rev-parse", "HEAD");
          assert.throws(() => f.git("cat-file", "-e", `${later}^{commit}`));
          f.state.runs[0].status = "completed";
          f.state.fullRuns[0].head_sha = later;
          assert.equal(f.git("rev-parse", "refs/remotes/origin/main"), f.source.sha);
        },
      },
    );
    assert.deepEqual(result, { ...f.source, channel: "stable", tag: "desktop-v1.2.4" });
    assert.equal(fetches, 2);
    assert.equal(f.git("rev-parse", "refs/remotes/origin/main"), later);
    assert.notEqual(result.sha, later);
  } finally {
    rmSync(upstream, { recursive: true, force: true });
    f.close();
  }
});
test("stable fails closed when refreshing main history fails", () => {
  const f = fixture();
  try {
    f.state.releases = [published(f.source)];
    let fetches = 0;
    const run = (exe, args) => {
      if (exe === "git" && args[0] === "fetch" && ++fetches === 2)
        throw Error("Main history refresh failed");
      return f.run(exe, args);
    };
    assert.throws(
      () => preflight({ root: f.root, channel: "stable", insiderTag: f.source.tag }, run),
      /Main history refresh failed/,
    );
    assert.equal(fetches, 2);
  } finally {
    f.close();
  }
});
test("preflight refuses missing, failed, pending or non-main qualification of the exact SHA", () => {
  const f = fixture({ publishedInsider: false });
  try {
    const valid = f.state.runs[0];
    const job = f.state.jobs[0];
    for (const mutation of [
      { conclusion: "failure" },
      { conclusion: "cancelled" },
      { status: "in_progress" },
      { head_sha: "b".repeat(40) },
      { head_branch: "other" },
      { event: "pull_request" },
      { event: "schedule" },
      { event: "workflow_dispatch" },
    ]) {
      f.state.runs = [{ ...valid, ...mutation }];
      assert.throws(() => preflight(f.automatic(), f.run));
    }
    f.state.runs = [valid, { ...valid, id: 43, run_number: 8, conclusion: "failure" }];
    assert.throws(() => preflight(f.automatic(), f.run));
    // A rerun keeps its run number/id; GitHub exposes only its latest attempt.
    f.state.runs = [{ ...valid, run_attempt: 2, conclusion: "failure" }];
    assert.throws(() => preflight(f.automatic(), f.run), /must succeed/);
    f.state.runs = [{ ...valid, run_attempt: 2, status: "in_progress", conclusion: null }];
    assert.throws(() => preflight(f.automatic(), f.run), /Waiting for main CI/);
    f.state.runs = [{ ...valid, run_attempt: 2 }];
    f.state.jobs = [{ ...job, conclusion: "failure" }];
    assert.throws(() => preflight(f.automatic(), f.run), /Check must succeed/);
    f.state.jobs = [job];
    assert.deepEqual(preflight(f.automatic(), f.run), f.source);
    f.state.runs = [];
    assert.throws(() => preflight(f.automatic(), f.run));
    f.state.runs = [valid];
    for (const mutation of [
      { name: "another" },
      { status: "in_progress" },
      { conclusion: "failure" },
    ]) {
      f.state.jobs = [{ ...job, ...mutation }];
      assert.throws(() => preflight(f.automatic(), f.run));
    }
    f.state.jobs = [];
    assert.throws(() => preflight(f.automatic(), f.run));
    f.state.apiFailure = true;
    assert.throws(() => preflight(f.automatic(), f.run));
  } finally {
    f.close();
  }
});
test("discovery skips unchanged published insiders and reuses only matching draft targets and metadata", () => {
  const f = fixture();
  try {
    assert.deepEqual(discover(f.source, f.run, f.root), { skip: false, reuse: false });
    f.state.releases = [published(f.source)];
    assert.deepEqual(discover(f.source, f.run, f.root), { skip: true, reuse: false });
    f.state.manifest.sourceSha = "b".repeat(40);
    assert.throws(() => discover(f.source, f.run, f.root));
    f.state.manifest.sourceSha = f.source.sha;
    f.state.releases = [];
    f.git("tag", "--no-sign", "v1.2.5-insider");
    assert.throws(() => discover(f.source, f.run, f.root), /backfill/);
    f.git("tag", "-d", "v1.2.5-insider");
    f.state.releases = [{ ...published(f.source), draft: true }];
    assert.deepEqual(discover(f.source, f.run, f.root), { skip: false, reuse: true });
    for (const mutation of [
      { launchCheck: undefined },
      { sourceSha: "b".repeat(40) },
      { version: "1.2.5" },
      { channel: "stable" },
      { tag: "v1.2.5-insider" },
    ]) {
      f.state.manifest = { sourceSha: f.source.sha, ...f.source, ...mutation };
      assert.throws(() => discover(f.source, f.run, f.root));
    }
    f.state.manifest = { sourceSha: f.source.sha, ...f.source };
    f.state.releases[0].target_commitish = "b".repeat(40);
    assert.throws(() => discover(f.source, f.run, f.root));
  } finally {
    f.close();
  }
});
test("insiders auto-publish from green main CI, dispatch stops at draft unless publish, stable also requests approval", () => {
  const enabled = (
    job,
    {
      channel = "beta",
      event = "workflow_dispatch",
      publish = false,
      reuse = false,
      skip = false,
      account = "success",
    } = {},
  ) =>
    Boolean(
      runInNewContext(workflow.jobs[job].if.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
        needs: {
          preflight: { outputs: { channel } },
          discover: { result: "success", outputs: { reuse: String(reuse), skip: String(skip) } },
          draft: { result: reuse && channel !== "stable" ? "skipped" : "success" },
          account: { result: account },
          promote: { result: channel === "stable" ? "success" : "skipped" },
        },
        github: { event_name: event },
        inputs: { publish },
        cancelled: () => false,
      }),
    );
  assert.equal(enabled("publish-insider", { event: "workflow_run" }), true);
  assert.equal(enabled("publish-insider"), false);
  assert.equal(enabled("publish-insider", { publish: true, reuse: true }), true);
  assert.equal(enabled("publish-insider", { event: "workflow_run", skip: true }), false);
  assert.equal(enabled("publish-insider", { event: "workflow_run", account: "failure" }), false);
  assert.equal(enabled("publish-insider", { channel: "stable", publish: true }), false);
  assert.equal(enabled("publish-stable", { channel: "stable" }), false);
  assert.equal(enabled("publish-stable", { channel: "stable", publish: true, reuse: true }), true);
  assert.equal(enabled("publish-stable", { publish: true }), false);
  assert.equal(workflow.jobs["publish-insider"].environment, undefined);
  assert.equal(workflow.jobs["publish-stable"].environment, "publish");
});

test("publication needs no certificate and verifies the resolved source", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.certified_zip_sha256, undefined);
  const dir = mkdtempSync(path.join(tmpdir(), "opensteer-publish-step-"));
  try {
    const calls = path.join(dir, "calls");
    writeFileSync(path.join(dir, "pnpm"), `#!/bin/sh\nprintf '%s\\n' "$*" > "${calls}"\n`, {
      mode: 0o755,
    });
    // Promoting a source that predates the publisher's flags: the publisher still
    // comes from verified main, and the source names what it must verify.
    const source = "1".repeat(40);
    const context = {
      github: { sha: "2".repeat(40) },
      needs: { preflight: { outputs: { sha: source, tooling_sha: "3".repeat(40) } } },
    };
    const draftCheckout = workflow.jobs.draft.steps.find((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(
      runInNewContext(draftCheckout.with.ref.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), context),
      context.needs.preflight.outputs.tooling_sha,
    );
    for (const job of ["publish-insider", "publish-stable"]) {
      const { steps } = workflow.jobs[job];
      const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
      assert.equal(
        runInNewContext(checkout.with.ref.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), context),
        context.needs.preflight.outputs.tooling_sha,
      );
      const step = steps.find((s) => s.run?.includes("publish --repo"));
      assert.equal(step.env.CERTIFIED_ZIP_SHA256, undefined);
      assert.equal(step.env.SOURCE_SHA, "${{ needs.preflight.outputs.sha }}");
      for (const hash of ["a".repeat(64), ""]) {
        execFileSync("bash", ["-c", step.run], {
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            TAG: "t",
            SOURCE_SHA: source,
            CERTIFIED_ZIP_SHA256: hash,
          },
        });
        assert.equal(
          readFileSync(calls, "utf8").trim(),
          `desktop:public-release publish --repo steerlabs/opensteer --tag t --source-sha ${source}`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ignored paths exclude only documentation and CI, preserving all desktop/APK source inputs", () => {
  const ignored = unreleasedPaths;
  const sourceFiles = execFileSync(
    "git",
    ["ls-files", "-z", "--", "apps", "packages", "scripts", "deploy", "patches"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const protectedFiles = [
    ...sourceFiles.filter((file) => file !== "packages/deployment-authority/src/released-api.ts"),
    "THIRD_PARTY_NOTICES.md",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".npmrc",
    "tsconfig.base.json",
    ".github/workflows/release.yml",
    ".github/scripts/release-plan.mjs",
  ];
  for (const pattern of ignored) {
    assert.ok(!pattern.startsWith("!"), "an exclusion cannot re-include a build input");
    for (const file of protectedFiles)
      assert.equal(path.matchesGlob(file, pattern), false, `${pattern} hides build input ${file}`);
  }
  for (const file of [
    "docs/releases.md",
    "packages/deployment-authority/src/released-api.ts",
    "README.md",
    "AGENTS.md",
    "CHANGELOG.md",
    ".github/ISSUE_TEMPLATE/bug.yml",
    ".github/workflows/ci.yml",
    ".github/scripts/ci-shards.json",
  ]) {
    assert.ok(
      ignored.some((pattern) => path.matchesGlob(file, pattern)),
      `should skip documentation/CI ${file}`,
    );
  }
  assert.ok(
    sourceFiles.some(
      (file) => file.startsWith("apps/runner/agent-skills/") && file.endsWith(".md"),
    ),
  );
  assert.equal(ignored.includes("**/*.md"), false);
});

test("a dispatch waits for its original SHA's main CI without advancing to a newer main", async () => {
  const f = fixture();
  try {
    f.state.runs[0].status = "in_progress";
    let clock = 0;
    let fetches = 0;
    const run = (exe, args) => {
      if (exe === "git" && args[0] === "fetch") fetches++;
      return f.run(exe, args);
    };
    const result = await qualifiedPreflight(
      { root: f.root, event: "workflow_dispatch", channel: "insider" },
      run,
      {
        now: () => clock,
        timeoutMs: 30,
        sleep: async (milliseconds) => {
          clock += milliseconds;
          writeFileSync(path.join(f.root, "change"), "new main");
          f.git("commit", "-am", "new main");
          f.git("update-ref", "refs/remotes/origin/main", f.git("rev-parse", "HEAD"));
          f.state.runs[0].status = "completed";
        },
      },
    );
    assert.deepEqual(result, f.source);
    assert.equal(fetches, 1);
    assert.notEqual(f.git("rev-parse", "HEAD"), result.sha);
  } finally {
    f.close();
  }
});
test("CI wait is bounded and failed main runs or API errors fail closed", async () => {
  const f = fixture();
  try {
    let clock = 0;
    f.state.runs = [];
    await assert.rejects(
      qualifiedPreflight({ root: f.root, event: "workflow_dispatch", channel: "insider" }, f.run, {
        now: () => clock,
        timeoutMs: 30,
        sleep: async (milliseconds) => {
          clock += milliseconds;
        },
      }),
      /wait budget/,
    );
    f.state.runs = [
      {
        id: 42,
        run_number: 7,
        head_sha: f.source.sha,
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
      },
    ];
    const neverSleep = async () => {
      assert.fail("failed CI must not be retried");
    };
    await assert.rejects(
      qualifiedPreflight({ root: f.root, event: "workflow_dispatch", channel: "insider" }, f.run, {
        sleep: neverSleep,
      }),
      /must succeed/,
    );
    f.state.apiFailure = true;
    await assert.rejects(
      qualifiedPreflight({ root: f.root, event: "workflow_dispatch", channel: "insider" }, f.run, {
        sleep: neverSleep,
      }),
      /API unavailable/,
    );
  } finally {
    f.close();
  }
});

test("a cancelled source skips cleanly only after main advances and a newer push CI exists", async () => {
  const f = fixture();
  try {
    f.state.runs[0].status = "in_progress";
    let clock = 0;
    let newerSha;
    const result = await qualifiedPreflight(
      { root: f.root, event: "workflow_dispatch", channel: "insider" },
      f.run,
      {
        now: () => clock,
        timeoutMs: 30,
        sleep: async (milliseconds) => {
          clock += milliseconds;
          writeFileSync(path.join(f.root, "change"), "newer main");
          f.git("commit", "-am", "newer main");
          newerSha = f.git("rev-parse", "HEAD");
          f.git("update-ref", "refs/remotes/origin/main", newerSha);
          f.state.runs[0].status = "completed";
          f.state.runs[0].conclusion = "cancelled";
          f.state.runs.push({
            ...f.state.runs[0],
            id: 44,
            run_number: 9,
            head_sha: newerSha,
            status: "queued",
            conclusion: null,
          });
        },
      },
    );
    assert.deepEqual(result, { ...f.source, superseded: true, supersededBy: newerSha });
    assert.equal(
      workflow.jobs.preflight.outputs.superseded,
      "${{ steps.resolve.outputs.superseded }}",
    );
    const evaluate = (job, needs) =>
      runInNewContext(workflow.jobs[job].if.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
        needs,
        cancelled: () => false,
        github: { event_name: "workflow_run" },
        inputs: { publish: true },
      });
    const needs = {
      preflight: { result: "success", outputs: { ...result, superseded: "true" } },
      discover: { result: "skipped", outputs: {} },
      build: { result: "skipped", outputs: {} },
      "agent-phone": { result: "skipped", outputs: {} },
      "build-windows": { result: "skipped", outputs: {} },
      draft: { result: "skipped", outputs: {} },
      promote: { result: "skipped", outputs: {} },
      account: { result: "skipped", outputs: {} },
    };
    for (const job of [
      "discover",
      "build",
      "agent-phone",
      "build-windows",
      "draft",
      "publish-insider",
      "publish-stable",
    ])
      assert.equal(Boolean(evaluate(job, needs)), false, job);

    const cancelled = { ...f.state.runs[0] };
    const newer = { ...f.state.runs[1] };
    for (const { main = newerSha, replacement = newer, conclusion = "cancelled" } of [
      { main: f.source.sha },
      { replacement: null },
      { replacement: { ...newer, run_number: cancelled.run_number - 1 } },
      { replacement: { ...newer, event: "pull_request" } },
      { replacement: { ...newer, head_branch: "other" } },
      {
        replacement: {
          ...newer,
          head_sha: f.source.sha,
          status: "completed",
          conclusion: "cancelled",
        },
      },
      { main: f.git("rev-parse", `${f.source.sha}^`) },
      { conclusion: "failure" },
      { conclusion: "success" },
    ]) {
      // Select the old source first, then change main/CI while qualification waits.
      f.git("update-ref", "refs/remotes/origin/main", f.source.sha);
      f.state.runs = [{ ...cancelled, status: "in_progress", conclusion: null }];
      f.state.jobs = [];
      clock = 0;
      await assert.rejects(
        qualifiedPreflight(
          { root: f.root, event: "workflow_dispatch", channel: "insider" },
          f.run,
          {
            now: () => clock,
            timeoutMs: 30,
            sleep: async (milliseconds) => {
              clock += milliseconds;
              f.git("update-ref", "refs/remotes/origin/main", main);
              f.state.runs = [{ ...cancelled, conclusion }, ...(replacement ? [replacement] : [])];
            },
          },
        ),
        conclusion === "success" ? /Check must succeed/ : /must succeed/,
      );
    }
  } finally {
    f.close();
  }
});

test("final release bytes launch before upload, before insider publication, with failure evidence", () => {
  const steps = workflow.jobs.build.steps;
  const prepare = steps.findIndex((s) => s.name === "Verify and prepare exact release bytes");
  const launch = steps.find((s) => s.name === "Launch check");
  assert.ok(steps.indexOf(launch) > prepare);
  assert.ok(
    steps.findIndex((s) => s.name === "Prepare checked release bytes") > steps.indexOf(launch),
  );
  assert.equal(launch.name, "Launch check");
  assert.equal(launch["timeout-minutes"], 4);
  assert.match(launch.run, /smoke-desktop-release.ts/);
  assert.match(launch.run, /--install-in-applications/);
  assert.doesNotMatch(launch.run, /Beta|release\/beta/);
  assert.match(launch.run, /release\/mac-arm64\/Opensteer.app/);
  assert.equal(steps.find((s) => s.name === "Launch failure artifacts").if, "failure()");
});

test("launch tooling comes from the verified main commit", () => {
  const steps = workflow.jobs.build.steps;
  const checkout = steps.find((step) => step.name === "Checkout launch tooling");
  assert.equal(checkout.with.ref, "${{ needs.preflight.outputs.tooling_sha }}");
  assert.equal(checkout.with["persist-credentials"], false);
  assert.match(
    steps.find((step) => step.name === "Launch check").run,
    /cd "\$RUNNER_TEMP\/launch-tooling"/,
  );
});

test("stable rebuilds in release and publishes through secret-free approval", () => {
  assert.doesNotMatch(workflow.jobs.build.if, /channel == 'beta'/);
  assert.equal(workflow.jobs.build.environment, "release");
  assert.equal(workflow.jobs.promote, undefined);
  assert.match(workflow.jobs.build.env.OPENSTEER_RELEASE_TRACK, /preflight.outputs.channel/);
  assert.equal(workflow.jobs["publish-stable"].environment, "publish");
  assert.doesNotMatch(JSON.stringify(workflow.jobs["publish-stable"]), /secrets\.|certified-zip/);
});

test("stable discovery refuses equal/older published Stable and tolerates first release or unrelated insiders", () => {
  const f = fixture();
  try {
    const stable = { ...f.source, channel: "stable", tag: "desktop-v1.2.4" };
    f.git("tag", "--no-sign", "desktop-v1.2.3");
    f.git("tag", "--no-sign", "v99.0.0-insider");
    assert.deepEqual(discover(stable, f.run, f.root), { skip: false, reuse: false });
    for (const tag of ["desktop-v1.2.4", "desktop-v1.2.5"]) {
      f.git("tag", "--no-sign", tag);
      assert.throws(() => discover(stable, f.run, f.root), /newer/);
      f.git("tag", "-d", tag);
    }
  } finally {
    f.close();
  }
});

test("stable refuses an insider reachable only through a merged side branch", () => {
  const f = fixture();
  try {
    f.git("checkout", "-b", "side");
    writeFileSync(path.join(f.root, "side"), "side");
    f.git("add", ".");
    f.git("commit", "-m", "side");
    const sha = f.git("rev-parse", "HEAD");
    const tag = "v1.2.5-insider";
    f.git("tag", "--no-sign", tag);
    f.git("checkout", "main");
    f.git("merge", "--no-ff", "side", "-m", "merge side");
    f.git("update-ref", "refs/remotes/origin/main", "HEAD");
    f.state.releases = [published({ sha, tag })];
    f.state.manifest = { sourceSha: sha, version: "1.2.5", channel: "beta", tag };
    assert.throws(
      () => preflight({ root: f.root, channel: "stable", insiderTag: tag }, f.run),
      /first-parent main/,
    );
  } finally {
    f.close();
  }
});
test("stable is gated only by the full run's jobs for what a release ships", async () => {
  const { releaseGateStep, releaseGating, notReleaseGating } =
    await import("./ci-release-gate.mjs");
  const f = fixture();
  try {
    f.state.releases = [published(f.source)];
    const options = { root: f.root, channel: "stable", insiderTag: f.source.tag };
    const message = /stable needs a green full CI run/;
    const green = { status: "completed", conclusion: "success" };
    const red = { status: "completed", conclusion: "failure" };
    // Matrix jobs carry their shard or task in parentheses.
    const names = Object.keys(releaseGating).flatMap((lane) =>
      ["tests", "integration", "native-mac"].includes(lane)
        ? [`${lane} (1)`, `${lane} (2)`]
        : [lane],
    );
    const gate = (step) => ({
      name: "Check",
      ...red,
      steps: [
        { name: "Set up job", ...green },
        { name: releaseGateStep, ...step },
        { name: "Run pnpm exec tsx scripts/ci-check.ts", ...red },
      ],
    });
    // Every platform a release publishes gates it, Windows included.
    assert.deepEqual(Object.keys(notReleaseGating), []);
    assert.ok(Object.hasOwn(releaseGating, "native-windows"));
    const jobs = ({ check = gate(green), gating = {} } = {}) => [
      ...names.map((name) => ({ name, ...green, ...gating[name] })),
      check,
    ];
    // Full run green.
    f.state.fullJobs = jobs({ check: { name: "Check", ...green } });
    assert.equal(preflight(options, f.run).sha, f.source.sha);
    // A red run whose gating jobs and gating verification are green still promotes.
    f.state.fullRuns[0].conclusion = "failure";
    f.state.fullJobs = jobs();
    assert.equal(preflight(options, f.run).sha, f.source.sha);
    // Red in a gating job, or Check's gating verification red, missing or still running.
    for (const name of ["tests (2)", "native-mac (1)", "native-windows", "android", "changes"]) {
      f.state.fullJobs = jobs({ gating: { [name]: red } });
      assert.throws(() => preflight(options, f.run), message, name);
    }
    for (const check of [
      gate(red),
      gate({ status: "in_progress", conclusion: null }),
      { name: "Check", ...red, steps: [] },
      { name: "Check", ...red },
    ]) {
      f.state.fullJobs = jobs({ check });
      assert.throws(() => preflight(options, f.run), message);
    }
    f.state.fullJobs = jobs().filter((job) => job.name !== "Check");
    assert.throws(() => preflight(options, f.run), message);
    // A gating job missing, skipped or cancelled.
    for (const lane of Object.keys(releaseGating)) {
      f.state.fullJobs = jobs().filter((job) => job.name.replace(/ \(.*\)$/u, "") !== lane);
      assert.throws(() => preflight(options, f.run), message, lane);
    }
    for (const conclusion of ["skipped", "cancelled"]) {
      f.state.fullJobs = jobs({ gating: { "browser-journeys": { conclusion } } });
      assert.throws(() => preflight(options, f.run), message, conclusion);
    }
    // The newest full run still decides; an older one cannot stand in for it.
    f.state.fullJobs = jobs({ gating: { lint: red } });
    f.state.fullRuns = [
      { ...f.state.fullRuns[0], id: 41, run_number: 6, conclusion: "success" },
      f.state.fullRuns[0],
    ];
    assert.throws(() => preflight(options, f.run), message);
  } finally {
    f.close();
  }
});

test("a command's output larger than Node's one megabyte default is returned whole", () => {
  // A page of 100 workflow runs is about 1.4 MB; the first automatic release failed on it.
  const size = 3 * 1024 * 1024;
  const output = execute(
    process.execPath,
    ["-e", `process.stdout.write("x".repeat(${size}))`],
    process.cwd(),
  );
  assert.equal(output.length, size);
});

// A published release of another tag, as `gh release download TAG --pattern release.json` reads it.
function withPublishedManifests(f, manifests) {
  const downloads = [];
  const run = (exe, args) => {
    if (exe === "gh" && args[0] === "release" && args[1] === "download") {
      downloads.push(args[2]);
      if (manifests[args[2]]) {
        writeFileSync(
          path.join(args[args.indexOf("--dir") + 1], "release.json"),
          JSON.stringify(manifests[args[2]]),
        );
        return "";
      }
    }
    return f.run(exe, args);
  };
  return { run, downloads };
}
test("every insider ships Windows, and a Stable exactly when its promoted insider did", () => {
  const f = fixture();
  try {
    const options = { root: f.root, channel: "stable", insiderTag: f.source.tag };
    const stable = { ...f.source, channel: "stable", tag: "desktop-v1.2.4" };
    f.state.releases = [published(f.source)];
    // The fixture's insider names both platforms.
    assert.deepEqual(preflight(options, f.run), stable);
    // A Mac-only insider, from before Windows shipped, promotes to a Mac-only Stable.
    delete f.state.manifest.platforms;
    assert.deepEqual(preflight(options, f.run), { ...stable, windows: "false" });
    // An insider naming anything else is refused rather than guessed.
    for (const platforms of [["win-x64"], ["mac-arm64"], ["win-x64", "mac-arm64"], null]) {
      f.state.manifest.platforms = platforms;
      assert.throws(() => preflight(options, f.run), /Unsupported release platforms/);
    }
    delete f.state.manifest.platforms;
    // Once a Stable shipped Windows, a Mac-only Stable would strand its Windows updaters.
    f.git("tag", "--no-sign", "desktop-v1.2.2");
    f.git("tag", "--no-sign", "desktop-v1.2.3");
    const combined = { platforms: ["mac-arm64", "win-x64"] };
    let published_ = withPublishedManifests(f, { "desktop-v1.2.3": combined });
    assert.throws(
      () => preflight(options, published_.run),
      /desktop-v1\.2\.3 already ships Windows x64/,
    );
    // The newest published Stable decides.
    published_ = withPublishedManifests(f, { "desktop-v1.2.2": combined, "desktop-v1.2.3": {} });
    assert.deepEqual(preflight(options, published_.run), { ...stable, windows: "false" });
    assert.deepEqual(published_.downloads, [f.source.tag, "desktop-v1.2.3"]);
    // A Stable that ships Windows never needs to look.
    f.state.manifest.platforms = combined.platforms;
    published_ = withPublishedManifests(f, { "desktop-v1.2.3": combined });
    assert.deepEqual(preflight(options, published_.run), stable);
    assert.deepEqual(published_.downloads, [f.source.tag]);
  } finally {
    f.close();
  }
  const insider = fixture({ publishedInsider: false });
  try {
    // Insiders ship Windows without reading any published manifest.
    const { run, downloads } = withPublishedManifests(insider, {});
    assert.equal(preflight(insider.automatic(), run).windows, "true");
    assert.equal(
      preflight({ root: insider.root, event: "workflow_dispatch", channel: "insider" }, run)
        .windows,
      "true",
    );
    assert.deepEqual(downloads, []);
  } finally {
    insider.close();
  }
});
test("discovery reuses a draft only when it ships the platforms preflight chose", () => {
  const f = fixture();
  try {
    f.state.releases = [{ ...published(f.source), draft: true }];
    assert.deepEqual(discover(f.source, f.run, f.root), { skip: false, reuse: true });
    // A Mac-only draft left from before Windows shipped is never published as this insider.
    delete f.state.manifest.platforms;
    assert.throws(() => discover(f.source, f.run, f.root), /delete it to rebuild/);
    // A Stable promoted from a Mac-only insider reuses only a Mac-only draft.
    const macOnly = { ...f.source, windows: "false" };
    assert.deepEqual(discover(macOnly, f.run, f.root), { skip: false, reuse: true });
    f.state.manifest.platforms = ["mac-arm64", "win-x64"];
    assert.throws(() => discover(macOnly, f.run, f.root), /delete it to rebuild/);
    f.state.manifest.platforms = ["win-x64"];
    assert.throws(() => discover(f.source, f.run, f.root), /Unsupported release platforms/);
    // Discovery never guesses which platforms a release ships.
    for (const windows of [undefined, "", "yes", true])
      assert.throws(() => discover({ ...f.source, windows }, f.run, f.root), /windows output/);
  } finally {
    f.close();
  }
});
const unwrap = (expression) => expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
test("Windows builds in its own signed, launch-checked job only when preflight ships it", () => {
  const { preflight: plan, discover: discovery, build } = workflow.jobs;
  const phone = workflow.jobs["agent-phone"];
  const windows = workflow.jobs["build-windows"];
  assert.equal(plan.outputs.windows, "${{ steps.resolve.outputs.windows }}");
  assert.equal(
    discovery.steps.find((step) => step.id === "discover").env.WINDOWS,
    "${{ needs.preflight.outputs.windows }}",
  );
  assert.deepEqual(phone.needs, ["preflight", "discover"]);
  assert.deepEqual(windows.needs, ["preflight", "discover"]);
  assert.equal(windows["timeout-minutes"], 150);
  assert.equal(phone["timeout-minutes"], 20);
  for (const job of ["agent-phone", "build-windows"]) {
    const runs = (windowsOutput, skip = "false", reuse = "false") =>
      Boolean(
        runInNewContext(workflow.jobs[job].if, {
          needs: {
            preflight: { outputs: { windows: windowsOutput } },
            discover: { outputs: { skip, reuse } },
          },
        }),
      );
    // The Mac app bundles the Agent Phone too, so a Mac-only Stable builds it as well.
    const macOnly = job === "agent-phone";
    assert.equal(runs("true"), true, job);
    assert.equal(runs("false"), macOnly, job);
    assert.equal(runs(undefined), macOnly, job);
    assert.equal(runs("true", "true"), false, job);
    assert.equal(runs("true", "false", "true"), false, job);
  }
  // The pinned actions the Mac build and draft already trust, plus the reviewed Azure login.
  const trusted = new Set(
    [build, workflow.jobs.draft].flatMap((job) => job.steps.flatMap((step) => step.uses ?? [])),
  );
  trusted.add("azure/login@7184910d9eb2b1c5e48f7073824a90609bb9b6d6");
  // As the Mac build pinned them until it took its machine's own Java and Android build tools.
  trusted.add("actions/setup-java@816722acf8fd27c9d1e9ae6ee6085da07e0d44c1");
  trusted.add("android-actions/setup-android@035682743ab223ec9c6169af09811dff8247e520");
  for (const job of [phone, windows])
    for (const step of job.steps) if (step.uses) assert.ok(trusted.has(step.uses), step.uses);
  const setupGo = (job) => job.steps.find((step) => step.uses?.startsWith("actions/setup-go@"));
  assert.deepEqual(setupGo(windows).with, setupGo(build).with);
  const gradle = phone.steps.find((step) => step.name === "Cache Gradle dependencies for releases");
  assert.match(gradle.with.key, /^release-only-gradle-v2-/);
  assert.equal(gradle.with["restore-keys"], undefined);
  // Job env cannot read the runner context; nothing there or anywhere in Windows is a secret.
  for (const job of [phone, windows])
    for (const [name, value] of Object.entries(job.env ?? {}))
      assert.doesNotMatch(String(value), /\$\{\{\s*runner\./, name);
  assert.doesNotMatch(JSON.stringify(windows), /secrets\./);
  for (const name of [
    "OPENSTEER_AZURE_SIGNING_ENDPOINT",
    "OPENSTEER_AZURE_SIGNING_ACCOUNT",
    "OPENSTEER_AZURE_SIGNING_PROFILE",
    "OPENSTEER_WINDOWS_PUBLISHER_NAME",
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
  ])
    assert.equal(windows.env[name], `\${{ vars.${name} }}`, name);
  assert.equal(windows.env.OPENSTEER_DESKTOP_TARGET_ARCH, "amd64");
  for (const name of [
    "OPENSTEER_RELEASE_TRACK",
    "OPENSTEER_RELEASE_VERSION",
    "OPENSTEER_SOURCE_REVISION",
  ])
    assert.equal(windows.env[name], build.env[name], name);
  const steps = windows.steps;
  const index = (predicate) => {
    const found = steps.findIndex(predicate);
    assert.ok(found >= 0, String(predicate));
    return found;
  };
  const named = (name) => index((step) => step.name === name);
  const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, "${{ needs.preflight.outputs.sha }}");
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.match(
    steps[named("Locate release phase timings")].run,
    /OPENSTEER_RELEASE_TIMING_FILE=\$RUNNER_TEMP\/release-timing\.jsonl.*GITHUB_ENV/,
  );
  // The computer use driver is part of every Windows release: its absence fails the build.
  const rust = steps[named("Rust toolchain for the computer use driver")].run;
  assert.match(rust, /Cargo\.toml" \]; then[^]*exit 1/);
  assert.doesNotMatch(rust, /exit 0/);
  const install = index((step) => step.run?.includes("stampReleaseVersion"));
  assert.match(steps[install].run, /^test "\$\(node -p process\.arch\)" = x64\nnode -e /);
  assert.ok(index((step) => step.uses === "./.github/actions/ci-setup") < install);
  const staged = named("Stage the signed Agent Phone");
  assert.ok(install < staged);
  assert.equal(phone.outputs.receipt_sha256, "${{ steps.stage.outputs.receipt_sha256 }}");
  const phoneStage = phone.steps.find((step) => step.id === "stage");
  assert.match(
    phoneStage.run,
    /cmp "\$desktop\/agent-phone-release\.json" "\$web\/agent-phone-release\.json"/,
  );
  const phoneUpload = phone.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.deepEqual(phoneUpload.with, {
    name: "agent-phone-${{ needs.preflight.outputs.channel }}-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/agent-phone/",
    "if-no-files-found": "error",
  });
  assert.ok(
    phone.steps.findIndex((step) => step.run?.includes("stampReleaseVersion")) <
      phone.steps.findIndex((step) => step.name === "Build signed Agent Phone"),
  );
  // Launch tooling comes from verified main, outside the source checkout.
  const tooling = steps[named("Checkout launch tooling")];
  assert.equal(tooling.with.ref, "${{ needs.preflight.outputs.tooling_sha }}");
  assert.match(steps[named("Install launch tooling")].run, /Move-Item[^\n]*launch-tooling/);
  // The signing module is pinned and must carry Microsoft's valid catalog signature before any use.
  const module = steps[named("Install TrustedSigning module")];
  assert.equal(module.shell, "powershell");
  assert.match(module.run, /SecurityProtocolType\]::Tls12/);
  assert.match(module.run, /Install-PackageProvider -Name NuGet -MinimumVersion 2\.8\.5\.201/);
  assert.match(
    module.run,
    /Install-Module -Name TrustedSigning -RequiredVersion 0\.5\.8 -Repository PSGallery -Scope CurrentUser -Force/,
  );
  assert.match(module.run, /catalog\.cat/);
  assert.match(module.run, /Get-AuthenticodeSignature -LiteralPath \$catalog/);
  assert.match(module.run, /\$signature\.Status -ne 'Valid'/);
  assert.match(module.run, /O=Microsoft Corporation/);
  assert.match(
    module.run,
    /\$expectedTreeHash = 'd9952b76523978a408e98aea229256bdb3653ace9296a8dbc057edb05d79dba0'/,
  );
  assert.match(module.run, /Get-ChildItem -LiteralPath \$current\.Path -Force/);
  assert.match(module.run, /Get-FileHash -LiteralPath \$item\.FullName -Algorithm SHA256/);
  assert.match(module.run, /if \(\$treeHash -ne \$expectedTreeHash\)/);
  const login = index((step) => step.uses?.startsWith("azure/login@"));
  assert.deepEqual(steps[login].with, {
    "client-id": "${{ vars.AZURE_CLIENT_ID }}",
    "tenant-id": "${{ vars.AZURE_TENANT_ID }}",
    "subscription-id": "${{ vars.AZURE_SUBSCRIPTION_ID }}",
  });
  const token = named("Check Azure Artifact Signing access");
  assert.match(
    steps[token].run,
    /az account get-access-token --resource https:\/\/codesigning\.azure\.net --output none/,
  );
  const signed = named("Build and sign Windows desktop");
  assert.equal(
    steps[signed].env.OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256,
    "${{ steps.agent-phone.outputs.receipt_sha256 }}",
  );
  assert.equal(steps[signed].env.OPENSTEER_WINDOWS_SIGNER, undefined);
  for (const legacyStep of [module, steps[login], steps[token]])
    assert.equal(legacyStep.if, "hashFiles('apps/desktop/scripts/windows-signer.json') == ''");
  assert.match(
    steps[signed].run,
    /pnpm desktop:build-release:windows --out \(Join-Path \$env:RUNNER_TEMP windows-build\)/,
  );
  assert.ok(named("Install TrustedSigning module") < login && login < token && token < signed);
  assert.ok(staged < signed && named("Install launch tooling") < signed);
  // The Azure session ends before anything runs the built app, and again when the job ends.
  const cleared = steps[signed + 1];
  assert.equal(cleared.name, "Clear Azure signing session before verification");
  assert.equal(cleared.if, "always()");
  assert.equal(cleared["continue-on-error"], undefined);
  assert.match(cleared.run, /az logout/);
  assert.match(cleared.run, /Remove-Item -LiteralPath \$config -Recurse -Force/);
  assert.equal(steps.at(-1).if, "always()");
  assert.equal(steps.at(-1)["continue-on-error"], true);
  assert.equal(steps.at(-1).run, cleared.run);
  assert.doesNotMatch(
    JSON.stringify(steps.slice(signed + 2, -1)),
    /azure\/login|AZURE_SUBSCRIPTION_ID|get-access-token/,
  );
  // The launch check installs the exact installer as a disposable standard user, which gets
  // only the listed variables: never the Azure identity or the OIDC token request.
  const launch = steps[named("Launch check as a standard user")];
  assert.ok(signed + 1 < steps.indexOf(launch));
  assert.match(launch.run, /Set-Location \(Join-Path \$env:RUNNER_TEMP launch-tooling\)/);
  assert.match(launch.run, /-Script \.github\/scripts\/ci-desktop-smoke-windows\.mjs/);
  assert.match(launch.run, /-Writable "\$env:RUNNER_TEMP\\launch"/);
  assert.match(
    launch.run,
    /OPENSTEER_WINDOWS_SMOKE_INSTALLER = "\$env:GITHUB_WORKSPACE\\apps\\desktop\\release\\Opensteer-win-x64-setup\.exe"/,
  );
  const variables = /-Variables (\S+)/.exec(launch.run)[1].split(",");
  assert.deepEqual(variables, ["PATH", "CI", "RUNNER_TEMP", "OPENSTEER_WINDOWS_SMOKE_INSTALLER"]);
  for (const variable of variables) assert.doesNotMatch(variable, /^(AZURE_|ACTIONS_ID_TOKEN_)/);
  assert.match(launch.run, /-TimeoutMinutes 23\b/);
  // Then the checked bytes are frozen by the verified-main publisher.
  const prepared = steps[named("Prepare checked Windows release bytes")];
  assert.ok(steps.indexOf(launch) < steps.indexOf(prepared));
  assert.match(prepared.run, /Set-Location \(Join-Path \$env:RUNNER_TEMP launch-tooling\)/);
  assert.match(
    prepared.run,
    /pnpm exec tsx scripts\/desktop-public-release\.ts prepare-windows --channel "\$env:OPENSTEER_RELEASE_TRACK"/,
  );
  // `pnpm <script>` escapes args via JSON.stringify on Windows, doubling backslashes in paths.
  assert.doesNotMatch(prepared.run, /pnpm desktop:public-release\b/);
  assert.match(
    prepared.run,
    /--installer "\$env:GITHUB_WORKSPACE\\apps\\desktop\\release\\Opensteer-win-x64-setup\.exe"/,
  );
  assert.match(prepared.run, /--feed "\$env:GITHUB_WORKSPACE\\apps\\desktop\\release\\\$feedName"/);
  assert.match(
    prepared.run,
    /\$feedName = if \(\$env:OPENSTEER_RELEASE_TRACK -eq 'beta'\) \{ 'insider\.yml' \} else \{ 'latest\.yml' \}/,
  );
  assert.match(prepared.run, /--out "\$env:RUNNER_TEMP\\prepared-windows" --launch-check-passed/);
  const upload = steps.find((step) => step.with?.path === "${{ runner.temp }}/prepared-windows/");
  assert.deepEqual(upload.with, {
    name: windows.outputs.artifact,
    path: "${{ runner.temp }}/prepared-windows/",
    "if-no-files-found": "error",
  });
  assert.ok(steps.indexOf(prepared) < steps.indexOf(upload));
  assert.equal(steps[named("Launch failure artifacts")].if, "failure()");
  assert.equal(steps[named("Release phase timings")].if, "always()");
  // Every PowerShell step that runs a native command checks its exit code.
  for (const step of [...steps, ...phone.steps].filter((step) => step.shell === "pwsh"))
    if (/^(pnpm|node|sdkmanager|az account)\b/m.test(step.run))
      assert.match(step.run, /if \(\$LASTEXITCODE\) \{ exit \$LASTEXITCODE \}/, step.name);
});
test("both apps start beside the Agent Phone's build and take what this run built", () => {
  const { build, "build-windows": windows, "agent-phone": phone, draft } = workflow.jobs;
  // A job reads only the outputs of jobs it waits for; any other renders empty.
  for (const [name, job] of Object.entries(workflow.jobs))
    for (const [, read] of JSON.stringify(job).matchAll(/needs\.([a-z-]+)\./g))
      assert.ok([job.needs ?? []].flat().includes(read), `${name} reads ${read}`);
  for (const job of [build, windows]) {
    assert.ok(!job.needs.includes("agent-phone"));
    const at = (name) => job.steps.findIndex((step) => step.name === name);
    const fetched = at("Fetch the signed Agent Phone");
    const waited = at("Wait for the signed Agent Phone");
    const staged = at("Stage the signed Agent Phone");
    const signed = job.steps.findIndex((step) => /^pnpm desktop:build-release/m.test(step.run));
    assert.equal(job.steps[fetched].background, true);
    assert.ok(job.steps[fetched]["timeout-minutes"] < job["timeout-minutes"]);
    assert.equal(job.steps[fetched]["continue-on-error"], undefined);
    assert.equal(job.steps[waited].wait, job.steps[fetched].id);
    assert.ok(fetched >= 0 && fetched < waited && waited + 1 === staged && staged < signed);
    assert.deepEqual(
      job.steps[fetched],
      build.steps.find((step) => step.id === "agent-phone"),
    );
    // Every later check is against the receipt this job reports to the draft.
    const digest = "${{ steps.agent-phone.outputs.receipt_sha256 }}";
    assert.equal(job.outputs.agent_phone_receipt, digest);
    assert.equal(job.steps[staged].env.OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256, digest);
    for (const copy of [
      /apps.desktop.generated-resources.agent-phone/,
      /apps.web.public.agent-phone/,
    ])
      assert.match(job.steps[staged].run, copy);
    assert.match(job.steps[staged].run, /node scripts\/release-agent-phone\.cjs/);
  }

  const fetch = build.steps.find((step) => step.id === "agent-phone");
  assert.equal(fetch.env.ARTIFACT, "agent-phone-${{ needs.preflight.outputs.channel }}");
  const first = ["2026-12-25T01:21:00Z", "2026-12-25T01:24:00Z"];
  const second = ["2026-12-25T01:26:10Z", "2026-12-25T01:29:10Z"];
  // Each poll takes the next answer, an undefined one being a failed request, and each look at the
  // artifacts the next listing, whose last one stays.
  const fetching = (answers, listings, { ran = second, failedDownloads = 0 } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "opensteer-fetch-step-"));
    try {
      const lines = (name, values) =>
        writeFileSync(
          path.join(dir, name),
          values.map((value) => `${value === undefined ? "" : JSON.stringify(value)}\n`).join(""),
        );
      lines(
        "polls",
        answers.map((conclusion) => {
          if (conclusion === undefined) return undefined;
          const jobs = [
            { name: "preflight", conclusion: "success" },
            { name: "build", conclusion: null },
          ];
          if (conclusion !== "unlisted")
            jobs.push({
              name: "agent-phone",
              conclusion,
              run_attempt: 2,
              started_at: ran[0],
              completed_at: conclusion && ran[1],
            });
          return { jobs };
        }),
      );
      lines(
        "listings",
        listings.map((artifacts) => artifacts && { artifacts }),
      );
      writeFileSync(path.join(dir, "failures"), "failure\n".repeat(failedDownloads));
      for (const name of ["output", "slept"]) writeFileSync(path.join(dir, name), "");
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      // The step's own commands: Git Bash on Windows has these, and no unzip, jq or shasum.
      for (const name of ["cut", "rm", "sha256sum"])
        symlinkSync(
          execFileSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim(),
          path.join(bin, name),
        );
      for (const [name, script] of Object.entries({
        gh: `next() { value=$(head -1 "$1"); sed 1d "$1" > rest; if [[ -s rest || "$1" == polls ]]; then mv rest "$1"; fi; }
fail() { echo '{"message":"no"}'; echo "gh: $1" >&2; exit 1; }
[[ "$2" == download && -e agent-phone ]] && fail "a half-written folder"
answer() { [[ -n "$value" ]] || fail "Server Error (HTTP 502)"; jq -r "$1" <<< "$value"; }
cd "${dir}"
case "$*" in
  "api repos/o/r/actions/runs/7/attempts/2/jobs"*) next polls; answer "$4" ;;
  "api --paginate repos/o/r/actions/runs/7/artifacts"*) next listings; answer "$5" ;;
  "run download 7 --repo o/r --name agent-phone-beta-"[12]" --dir agent-phone")
    mkdir -p agent-phone/desktop
    if [[ -s failures ]]; then sed 1d failures > rest; mv rest failures; fail "connection reset"; fi
    echo "$7" > agent-phone/desktop/agent-phone-release.json ;;
  *) fail "unexpected: $*" ;;
esac`,
        // Ends a loop that would never stop.
        sleep: `echo "$1" >> "${dir}/slept"; [[ $(wc -l < "${dir}/slept") -lt 40 ]]`,
      }))
        writeFileSync(
          path.join(bin, name),
          `#!/bin/bash\nPATH="${process.env.PATH}"\n${script}\n`,
          { mode: 0o755 },
        );
      const result = spawnSync("/bin/bash", ["-eo", "pipefail", "-c", fetch.run], {
        encoding: "utf8",
        env: {
          PATH: bin,
          RUNNER_TEMP: dir,
          ARTIFACT: "agent-phone-beta",
          GITHUB_OUTPUT: path.join(dir, "output"),
          GITHUB_REPOSITORY: "o/r",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_RUN_ID: "7",
        },
      });
      const left = (name) => readFileSync(path.join(dir, name), "utf8").split("\n").slice(0, -1);
      return {
        ...result,
        output: readFileSync(path.join(dir, "output"), "utf8"),
        unread: left("polls").length,
        waited: left("slept").reduce((sum, seconds) => sum + Number(seconds), 0),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const receipt = ({ name }) =>
    `receipt_sha256=${createHash("sha256").update(`${name}\n`).digest("hex")}\n`;
  // A full rerun: the first attempt's artifact is there from the start, with the higher ID.
  const earlier = { id: 90, name: "agent-phone-beta-1", created_at: "2026-12-25T01:23:54Z" };
  const other = { id: 50, name: "desktop-timings-beta", created_at: "2026-12-25T01:27:00Z" };
  const current = { id: 20, name: "agent-phone-beta-2", created_at: "2026-12-25T01:29:06Z" };
  const all = [earlier, other, current];
  for (const [answers, listings, options] of [
    [["unlisted", null, undefined, "success"], [all]],
    [["success"], [all], { failedDownloads: 2 }],
    // GitHub lists it late: the first attempt's is never taken in its place.
    [["success"], [undefined, [earlier, other], all]],
  ]) {
    const done = fetching(answers, listings, options);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.equal(done.output, receipt(current));
    assert.equal(done.unread, 0);
  }
  // Rerunning only failed jobs lists the job that succeeded before, with the times it really ran.
  assert.equal(fetching(["success"], [all], { ran: first }).output, receipt(earlier));
  for (const conclusion of ["failure", "cancelled"]) {
    const stopped = fetching([null, conclusion, "success"], [all]);
    assert.equal(stopped.status, 1, conclusion);
    assert.match(stopped.stdout, new RegExp(`agent-phone job ended as ${conclusion}`));
    assert.deepEqual([stopped.output, stopped.unread], ["", 1]);
  }
  // An error that stays ends the step in minutes, and is named.
  for (const [listing, failedDownloads, error] of [
    [undefined, 0, /^::error::.*HTTP 502/m],
    [[earlier], 0, /^::error::.*does not list its artifact/m],
    [all, 99, /^::error::.*connection reset/m],
  ]) {
    const stopped = fetching(["success"], [listing], { failedDownloads });
    assert.equal(stopped.status, 1);
    assert.match(stopped.stdout, error);
    assert.equal(stopped.output, "");
    assert.ok(stopped.waited >= 240 && stopped.waited <= 300, String(stopped.waited));
  }

  // The receipt reaches the draft apart from the artifact, before anything is drafted.
  assert.equal(phone.outputs.receipt_sha256, "${{ steps.stage.outputs.receipt_sha256 }}");
  const check = draft.steps[0];
  assert.deepEqual(check.env, {
    BUILT: "${{ needs.agent-phone.outputs.receipt_sha256 }}",
    MAC: "${{ needs.build.outputs.agent_phone_receipt }}",
    SHIPS_WINDOWS: "${{ needs.preflight.outputs.windows }}",
    WINDOWS: "${{ needs.build-windows.outputs.agent_phone_receipt }}",
  });
  assert.equal(check.if, undefined);
  for (const [BUILT, MAC, SHIPS_WINDOWS, WINDOWS, status] of [
    ["a", "a", "true", "a", 0],
    ["a", "a", "false", "", 0],
    ["a", "b", "true", "a", 1],
    ["a", "a", "true", "b", 1],
    ["a", "a", "true", "", 1],
    ["a", "", "false", "", 1],
    ["", "", "false", "", 1],
  ])
    assert.equal(
      spawnSync("bash", ["-eo", "pipefail", "-c", check.run], {
        env: { PATH: process.env.PATH, BUILT, MAC, SHIPS_WINDOWS, WINDOWS },
      }).status,
      status,
      JSON.stringify([BUILT, MAC, SHIPS_WINDOWS, WINDOWS]),
    );
});
test("the draft reads each file by the name its own attempt gave it", () => {
  const { draft } = workflow.jobs;
  const downloads = draft.steps.filter((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  // download-artifact takes the highest ID of one name, which can be an earlier attempt's.
  const makers = downloads.map(
    (step) => /^\$\{\{ needs\.([a-z-]+)\.outputs\.artifact \}\}$/.exec(step.with.name)?.[1],
  );
  assert.deepEqual(makers, ["build", "build-windows", "home-images"]);
  for (const name of makers) {
    const { artifact } = workflow.jobs[name].outputs;
    assert.match(artifact, /-\$\{\{ github\.run_attempt \}\}$/, name);
    assert.equal(
      workflow.jobs[name].steps.filter((step) => step.with?.name === artifact).length,
      1,
    );
  }
});
test("the packaged Mac app was verified against the receipt this job fetched", () => {
  const steps = workflow.jobs.build.steps;
  const signing = steps.find((step) => step.name === "Sign, notarize and staple desktop");
  const digest = "OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256";
  assert.equal(signing.env[digest], "${{ steps.agent-phone.outputs.receipt_sha256 }}");
  const checked = signing.run.slice(signing.run.indexOf("pnpm desktop:build-release"));
  const dir = mkdtempSync(path.join(tmpdir(), "opensteer-receipt-step-"));
  try {
    mkdirSync(path.join(dir, "macos-build"));
    writeFileSync(path.join(dir, "macos-build", "agent-phone-release.json"), "receipt");
    writeFileSync(path.join(dir, "pnpm"), "#!/bin/sh\n", { mode: 0o755 });
    for (const [receipt, status] of [
      ["receipt", 0],
      ["another", 1],
    ])
      assert.equal(
        spawnSync("bash", ["-euo", "pipefail", "-c", checked], {
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            RUNNER_TEMP: dir,
            [digest]: createHash("sha256").update(receipt).digest("hex"),
          },
        }).status,
        status,
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("the draft holds both platforms, or the Mac alone for a Mac-only Stable", () => {
  const draft = workflow.jobs.draft;
  assert.deepEqual(draft.needs, [
    "preflight",
    "build",
    "agent-phone",
    "build-windows",
    "home-images",
  ]);
  const enabled = (windows, build, buildWindows, homeImages = "success", phone = "success") =>
    Boolean(
      runInNewContext(unwrap(draft.if), {
        needs: {
          preflight: { outputs: { windows } },
          "agent-phone": { result: phone },
          build: { result: build },
          "build-windows": { result: buildWindows },
          "home-images": { result: homeImages },
        },
        cancelled: () => false,
      }),
    );
  assert.equal(enabled("true", "success", "success"), true);
  // The Home's images never hold the apps back.
  for (const result of ["failure", "skipped", "cancelled"])
    assert.equal(enabled("true", "success", "success", result), true, result);
  for (const result of ["failure", "skipped", "cancelled"])
    assert.equal(enabled("true", "success", result), false, result);
  assert.equal(enabled("false", "success", "skipped"), true);
  for (const result of ["success", "failure"])
    assert.equal(enabled("false", "success", result), false, result);
  for (const result of ["failure", "skipped"])
    assert.equal(enabled("true", result, "success"), false, result);
  // Rerun alone, a failed Agent Phone job leaves both apps of the attempt before.
  for (const result of ["failure", "skipped"])
    assert.equal(enabled("true", "success", "success", "success", result), false, result);
  const steps = draft.steps;
  const drafted = steps.findIndex(
    (step) =>
      step.run ===
      'pnpm desktop:public-release draft --dir "$RUNNER_TEMP/prepared" --repo steerlabs/opensteer',
  );
  const merge = steps.findIndex((step) => step.name === "Merge the Mac and Windows release bytes");
  assert.equal(merge, drafted - 3);
  const windowsDownload = steps[merge - 1];
  const macDownload = steps[merge - 2];
  assert.deepEqual(macDownload.with, {
    name: "${{ needs.build.outputs.artifact }}",
    path: "${{ runner.temp }}/prepared",
  });
  assert.equal(macDownload.if, undefined);
  assert.deepEqual(windowsDownload.with, {
    name: "${{ needs.build-windows.outputs.artifact }}",
    path: "${{ runner.temp }}/prepared-windows",
  });
  for (const step of [windowsDownload, steps[merge]])
    assert.equal(step.if, "needs.preflight.outputs.windows == 'true'");
  // The merged directory takes the Mac part's place, where the unchanged draft step reads it.
  const dir = mkdtempSync(path.join(tmpdir(), "opensteer-merge-step-"));
  try {
    const calls = path.join(dir, "calls");
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin", "pnpm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\n`, {
      mode: 0o755,
    });
    mkdirSync(path.join(dir, "prepared"));
    writeFileSync(path.join(dir, "prepared", "release.json"), "mac");
    execFileSync("bash", ["-eo", "pipefail", "-c", steps[merge].run], {
      env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: dir },
    });
    assert.equal(readFileSync(path.join(dir, "prepared-mac", "release.json"), "utf8"), "mac");
    assert.equal(
      readFileSync(calls, "utf8").trim(),
      `desktop:public-release merge --mac-dir ${dir}/prepared-mac --windows-dir ${dir}/prepared-windows --out ${dir}/prepared`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("the Home's images are built without a right, named in the draft, and pushed only after publication", () => {
  const { "home-images": build, draft, "home-publish": push } = workflow.jobs;
  const enabled = (job, context) =>
    Boolean(runInNewContext(unwrap(job.if), { cancelled: () => false, ...context }));
  const discovered = (outputs, preview = "", event = "workflow_run", publish = false) => ({
    needs: { preflight: { outputs: { preview } }, discover: { outputs } },
    github: { event_name: event },
    inputs: { publish },
  });
  assert.equal(enabled(build, discovered({ skip: "false", reuse: "false" })), true);
  for (const context of [
    discovered({ skip: "true", reuse: "false" }),
    discovered({ skip: "false", reuse: "true" }),
    discovered({ skip: "false", reuse: "false" }, "true"),
    // A run that stops at the draft would leave one naming images nobody pushed.
    discovered({ skip: "false", reuse: "false" }, "", "workflow_dispatch"),
  ])
    assert.equal(enabled(build, context), false);
  assert.equal(
    enabled(build, discovered({ skip: "false", reuse: "false" }, "", "workflow_dispatch", true)),
    true,
  );
  assert.ok(build["timeout-minutes"] <= 25);
  // The build holds no token: only a Stable reads its insider's public release with one.
  for (const step of build.steps)
    assert.equal(
      JSON.stringify(step).includes("github.token"),
      step.env?.INSIDER_TAG !== undefined,
    );
  assert.doesNotMatch(JSON.stringify(build.steps), /login|publish/u);

  // Also when it publishes the draft an earlier run left: that one's archives are still there.
  const pushing = (published) =>
    enabled(push, { needs: { "publish-insider": { result: published } } });
  assert.equal(pushing("success"), true);
  for (const result of ["failure", "skipped", "cancelled"])
    assert.equal(pushing(result), false, result);
  const archives = build.steps.find((step) => step.with?.["retention-days"]);
  assert.equal(archives.with.name, "home-images-${{ needs.preflight.outputs.version }}");
  // An Insider is built from its own source; pushing and promoting take main's tooling.
  const ref = (job) => job.steps[0].with.ref;
  const outputs = { sha: "source", tooling_sha: "tooling" };
  for (const [channel, expected] of [
    ["beta", "source"],
    ["stable", "tooling"],
  ])
    assert.equal(
      render(ref(build), { needs: { preflight: { outputs: { ...outputs, channel } } } }),
      expected,
    );
  assert.equal(ref(push), "${{ needs.preflight.outputs.tooling_sha }}");
  // Nobody waits for the push.
  for (const job of Object.values(workflow.jobs))
    assert.ok(![job.needs ?? []].flat().includes("home-publish"));

  const name = draft.steps.find((step) => step.name === "Name the Home's images in the release");
  const download = draft.steps[draft.steps.indexOf(name) - 1];
  assert.equal(download["continue-on-error"], true);
  for (const step of [download, name])
    assert.equal(step.if, "needs.home-images.outputs.built == 'true'");
  for (const works of [true, false]) {
    const dir = mkdtempSync(path.join(tmpdir(), "opensteer-home-step-"));
    try {
      mkdirSync(path.join(dir, "bin"));
      mkdirSync(path.join(dir, "prepared"));
      writeFileSync(path.join(dir, "prepared", "release.json"), "apps");
      writeFileSync(
        path.join(dir, "bin", "pnpm"),
        works
          ? `#!/bin/sh\nmkdir "${dir}/prepared-home" && echo home > "${dir}/prepared-home/release.json"\n`
          : "#!/bin/sh\nexit 1\n",
        { mode: 0o755 },
      );
      execFileSync("bash", ["-eo", "pipefail", "-c", name.run], {
        env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: dir },
      });
      assert.equal(
        readFileSync(path.join(dir, "prepared", "release.json"), "utf8").trim(),
        works ? "home" : "apps",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
test("preview dispatch is draft-only, skips account and publication, uses its own concurrency group, and never reuses drafts", () => {
  const f = fixture();
  assert.equal(render(workflow.concurrency.group, dispatch("preview")), "release-desktop-preview");
  assert.notEqual(
    render(workflow.concurrency.group, dispatch("preview")),
    render(workflow.concurrency.group, dispatch("insider")),
  );
  assert.throws(
    () => preflight({ root: f.root, channel: "preview", publish: true }, f.run),
    /draft-only/u,
  );
  assert.throws(
    () => preflight({ root: f.root, channel: "preview", insiderTag: "v1.2.4-insider" }, f.run),
    /insider_tag/u,
  );
  const plan = preflight({ root: f.root, channel: "preview" }, f.run);
  assert.deepEqual(plan, { ...f.source, preview: "true" });
  // Discovery returns skip=false, reuse=false without touching GitHub even when a release exists.
  const calls = [];
  const discovered = discover(plan, (...args) => {
    calls.push(args);
    throw Error("discover should not query GitHub for preview dispatches");
  });
  assert.deepEqual(discovered, { skip: false, reuse: false });
  assert.deepEqual(calls, []);
  const previewContext = {
    github: { event_name: "workflow_dispatch" },
    inputs: { publish: true },
    cancelled: () => false,
    needs: {
      preflight: {
        outputs: { channel: "beta", superseded: "", preview: "true", windows: "true" },
      },
      discover: { result: "success", outputs: { skip: "false", reuse: "false" } },
      account: { result: "skipped" },
      draft: { result: "success" },
    },
  };
  assert.equal(runInNewContext(workflow.jobs.account.if, previewContext), false);
  assert.equal(
    runInNewContext(
      workflow.jobs["publish-insider"].if.replace(/^\$\{\{\s*|\s*\}\}$/gu, ""),
      previewContext,
    ),
    false,
  );
  const normalDraft = workflow.jobs.draft.steps.find(
    (step) =>
      step.run ===
      'pnpm desktop:public-release draft --dir "$RUNNER_TEMP/prepared" --repo steerlabs/opensteer',
  );
  const previewDraft = workflow.jobs.draft.steps.find((step) =>
    step.run?.includes('--preview "$PREVIEW_ID"'),
  );
  assert.equal(normalDraft?.if, "needs.preflight.outputs.preview != 'true'");
  assert.equal(previewDraft?.if, "needs.preflight.outputs.preview == 'true'");
});

test("the release workflow names no unreviewed signing tool", async () => {
  const { auditSigningInvocations } = await import("../../scripts/signing-invocation-guard.ts");
  assert.deepEqual(
    auditSigningInvocations([{ file: ".github/workflows/release.yml", source: text }]),
    [],
  );
});
