import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { sameAccountWire, ordinaryAccountReady } from "./home-account.mjs";
import { parseDocument } from "yaml";
import {
  execute,
  preflight,
  waitForHomeChecks,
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
  assert.deepEqual(Object.keys(workflow.on).sort(), [
    "workflow_call",
    "workflow_dispatch",
    "workflow_run",
  ]);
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
        inputs: {},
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
  const agentPhoneBuild = workflow.jobs.build.steps.find(
    (step) => step.name === "Build signed Agent Phone",
  );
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
    const permissions = {
      contents: ["discover", "draft", "publish-insider", "publish-stable", "home-publish"].includes(
        name,
      )
        ? "write"
        : "read",
      ...(["preflight", "home-images"].includes(name) ? { actions: "read" } : {}),
      // Account and Windows signing federate the run's identity; neither holds a secret.
      ...(["account", "account-image", "build-windows"].includes(name)
        ? { "id-token": "write" }
        : {}),
      ...(name === "home-images" ? { packages: "write" } : {}),
    };
    assert.deepEqual(
      job.permissions ?? workflow.permissions,
      name === "sign" ? { "id-token": "write", attestations: "write" } : permissions,
    );
    assert.equal(
      job.environment,
      {
        build: "release",
        "agent-phone": "release",
        "build-windows": "release",
        "publish-stable": "publish",
        account: "account",
        "account-image": "account",
      }[name],
    );
    for (const step of job.steps) {
      if (step.uses && step.uses !== "./.github/actions/ci-setup") assert.match(step.uses, pinned);
      if (step.uses?.startsWith("actions/checkout@"))
        assert.equal(step.with["persist-credentials"], false);
      if (JSON.stringify(step).includes("secrets.") && name !== "build") {
        // The Linux Agent Phone build holds the keystore exactly as the Mac build does.
        if (name === "agent-phone") {
          assert.deepEqual(step, agentPhoneBuild);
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
function fixture({ publishedInsider = true, homeTrials = true } = {}) {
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
  if (homeTrials) {
    mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
    writeFileSync(path.join(root, ".github/workflows/home-release.yml"), "trial");
  }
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
test("builds can start with main CI but neither Account nor Home can proceed without its exact green Check", async (t) => {
  const f = fixture();
  t.after(f.close);
  const run = f.state.runs[0];
  run.status = "in_progress";
  run.conclusion = null;
  const build = preflight(
    { ...f.automatic(), home: true, live: f.source.sha, prepare: true },
    f.run,
  );
  assert.equal(build.sha, f.source.sha);
  const gate = () =>
    waitForHomeChecks(build.sha, f.run, f.root, async (ms) => {
      assert.equal(ms, 30000);
      run.status = "completed";
      run.conclusion = "success";
    });
  assert.equal(await gate(), true);
  for (const conclusion of ["cancelled", "failure"]) {
    run.conclusion = conclusion;
    assert.equal(await gate(), false);
  }
  run.conclusion = "success";
  f.state.jobs[0].conclusion = "failure";
  await assert.rejects(gate(), /Check must succeed/);
});

test("no Home is built from a commit without Home trials, whichever way chose it", (t) => {
  const f = fixture({ homeTrials: false });
  t.after(f.close);
  const { sha, tag } = f.source;
  const release = { id: 55, tag_name: tag, target_commitish: sha, prerelease: true };
  f.state.releases.push({ ...release, immutable: true, draft: false });
  const home = (options) => preflight({ ...f.automatic(), home: true, ...options }, f.run);
  // The live Account already runs this very commit, or the Insider proves its rollout.
  for (const live of [sha, undefined])
    for (const prepare of [true, false])
      assert.equal(
        home({ live, prepare }).supersededBy,
        "waiting for the first desktop with Home trials",
        `${live ? "same Account" : "Insider"}, prepare=${prepare}`,
      );
});

test("eight Homes reserve first-page space for an Insider until a newer Beta arrives", (t) => {
  const f = fixture();
  t.after(f.close);
  for (let i = 5; i <= 13; i++) {
    writeFileSync(path.join(f.root, "change"), String(i));
    f.git("commit", "-am", String(i));
    if (i <= 11) f.git("tag", "--no-sign", "home-v1.2." + i);
  }
  const sha = f.git("rev-parse", "HEAD");
  f.git("update-ref", "refs/remotes/origin/main", sha);
  const prepare = () =>
    preflight({ ...f.automatic(), sourceSha: sha, home: true, live: sha, prepare: true }, f.run);
  assert.equal(prepare().superseded, undefined);
  f.git("tag", "--no-sign", "home-v1.2.4", f.source.sha);
  assert.equal(prepare().supersededBy, "waiting for the next Beta");
  f.git("tag", "-d", "home-v1.2.4");
  f.git("tag", "--no-sign", "home-v1.2.12", "HEAD^");
  assert.equal(prepare().superseded, true);
  assert.equal(prepare().supersededBy, "waiting for the next Beta");
  f.git("tag", "--no-sign", "v1.2.12-insider", "HEAD^");
  assert.equal(prepare().superseded, undefined);
});

test("the website or documentation alone builds no Home, and the next change to the app does", (t) => {
  const f = fixture();
  t.after(f.close);
  const commit = (file, words) => {
    mkdirSync(path.dirname(path.join(f.root, file)), { recursive: true });
    writeFileSync(path.join(f.root, file), words);
    f.git("add", ".");
    f.git("commit", "-m", file);
    f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  const home = (prepare) => {
    const sha = f.git("rev-parse", "HEAD");
    f.state.runs[0].head_sha = sha;
    return preflight({ ...f.automatic(), sourceSha: sha, home: true, live: sha, prepare }, f.run);
  };
  commit("apps/marketing/help.html", "help");
  assert.equal(home(true).superseded, undefined, "the app's own first change has no Home yet");
  f.git("tag", "--no-sign", "home-v1.2.4", f.source.sha);
  for (const file of ["apps/marketing/help.html", "docs/releases.md"]) {
    commit(file, "new words");
    for (const prepare of [true, false]) {
      const plan = home(prepare);
      assert.equal(plan.superseded, true, `${file}, prepare=${prepare}`);
      assert.equal(plan.supersededBy, "home-v1.2.4");
    }
  }
  commit("apps/marketing/package.json", "{}");
  assert.equal(home(true).superseded, undefined, "a file of the container's build");
  f.git("tag", "--no-sign", "home-v1.2.7", "HEAD");
  commit("change", "app");
  commit("apps/marketing/help.html", "newest words");
  assert.equal(home(true).superseded, undefined, "the app's change waits below the website's");
  f.git("tag", "--no-sign", "home-v1.2.9", "HEAD");
  mkdirSync(path.join(f.root, "docs"), { recursive: true });
  f.git("mv", "change", "docs/change");
  f.git("commit", "-m", "move");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(home(true).superseded, undefined, "a file that moved out of the app");
});

test("a Home cannot report updateFailure before the serving Account accepts it", (t) => {
  const f = fixture({ publishedInsider: false });
  t.after(f.close);
  const dir = path.join(f.root, "deploy/home");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "common.sh"), readFileSync("deploy/home/common.sh"));
  // Only the compact health report changes. No protocol lock or Account source
  // change can mask a missing check of the shell sender.
  const report = (body) => {
    writeFileSync(path.join(dir, "machine-status.sh"), `ask_account health /dev/null '${body}'\n`);
    f.git("add", ".");
    f.git("commit", "-m", "report");
    return f.git("rev-parse", "HEAD");
  };
  const old = report("{lastUpdate: .}");
  const sha = report("{lastUpdate: ., updateFailure: $cause}");
  f.git("update-ref", "refs/remotes/origin/main", sha);
  f.state.runs.push({ ...f.state.runs[0], id: 44, run_number: 8, head_sha: sha });
  for (const prepare of [true, false]) {
    const home = (live) =>
      preflight({ ...f.automatic(), sourceSha: sha, home: true, prepare, live }, f.run);
    assert.equal(home(old).supersededBy, "waiting for desktop Account");
    assert.equal(home(sha).sha, sha);
  }
});

test("an Account wire change waits for an immutable desktop release of that exact source", (t) => {
  const f = fixture({ publishedInsider: false });
  t.after(f.close);
  const live = f.source.sha;
  mkdirSync(path.join(f.root, ".github/scripts"), { recursive: true });
  writeFileSync(path.join(f.root, ".github/scripts/home-images.sh"), "changed signed document");
  f.git("add", ".");
  f.git("commit", "-m", "change");
  const sha = f.git("rev-parse", "HEAD");
  f.git("update-ref", "refs/remotes/origin/main", sha);
  f.state.runs.push({ ...f.state.runs[0], id: 44, run_number: 8, head_sha: sha });
  const home = (source) => preflight({ ...f.automatic(), home: true, live: source }, f.run);
  assert.equal(home(live).superseded, true);
  assert.equal(home(undefined).superseded, true);
  assert.equal(home(sha).sha, sha);
  const tag = "v1.2.5-insider";
  f.git("tag", "--no-sign", tag, sha);
  const release = {
    id: 55,
    tag_name: tag,
    target_commitish: sha,
    prerelease: true,
    immutable: true,
    draft: true,
  };
  f.state.releases.push(release);
  f.state.manifest = { ...f.state.manifest, sourceSha: sha, version: "1.2.5", tag };
  assert.throws(() => home(undefined), /immutable Insider/);
  release.draft = false;
  assert.equal(home(live).superseded, true);
  assert.equal(home(undefined).ordinary, "true");
  assert.equal(home(undefined).sha, sha);
  // A further green merge cannot borrow a previous Beta's Account proof.
  writeFileSync(path.join(f.root, ".github/scripts/home-images.sh"), "another change");
  f.git("commit", "-am", "arrived while desktop was building");
  const next = f.git("rev-parse", "HEAD");
  f.git("update-ref", "refs/remotes/origin/main", next);
  f.state.runs.push({ ...f.state.runs[0], id: 45, run_number: 9, head_sha: next });
  assert.equal(home(sha).sha, sha);
  assert.equal(home(sha).ordinary, "true");
  assert.equal(home(next).sha, next);
  f.state.manifest.launchCheck = "failed";
  assert.throws(() => home(undefined), /launch-checked/);
  f.state.manifest.launchCheck = "passed";
  f.state.manifest.sourceSha = live;
  assert.throws(() => home(undefined), /manifest disagrees/);
});

test("only unchanged Home calls and signed documents may precede a desktop rollout", (t) => {
  const f = fixture({ publishedInsider: false });
  t.after(f.close);
  const change = (file, text) => {
    const name = path.join(f.root, file);
    mkdirSync(path.dirname(name), { recursive: true });
    writeFileSync(name, text);
    f.git("add", ".");
    f.git("commit", "-m", "change");
    return f.git("rev-parse", "HEAD");
  };
  const shell = "deploy/home/common.sh";
  const contents = readFileSync(shell, "utf8");
  const live = change(shell, contents);
  const unrelated = change("apps/host/src/main.ts", "local only");
  assert.equal(sameAccountWire(f.root, live, unrelated), true);
  assert.equal(sameAccountWire(f.root, unrelated, live), false);
  assert.equal(sameAccountWire(f.root, "b".repeat(40), unrelated), false);
  assert.equal(ordinaryAccountReady(f.root, unrelated, live, unrelated), false);
  assert.equal(ordinaryAccountReady(f.root, unrelated, undefined, unrelated), true);
  assert.equal(ordinaryAccountReady(f.root, unrelated, unrelated, live), true);
  assert.equal(ordinaryAccountReady(f.root, unrelated, "b".repeat(40), live), false);
  const modified = change(
    shell,
    contents.replace("ask_account release-feed", "ask_account new-feed"),
  );
  assert.equal(sameAccountWire(f.root, live, modified), false);
  const restored = change(shell, contents);
  assert.equal(sameAccountWire(f.root, live, restored), true);
  for (const file of [
    "apps/host/src/identity/managed-home-claim.ts",
    "packages/control-plane-protocol/wire.lock.json",
    "packages/deployment-authority/src/document.ts",
    ".github/scripts/home-account-clients.json",
  ]) {
    const previous = f.git("rev-parse", "HEAD");
    assert.equal(sameAccountWire(f.root, previous, change(file, "new")), false, file);
  }
});

test("a late success picks the newest green Home and never backfills an older one", (t) => {
  const f = fixture();
  t.after(f.close);
  mkdirSync(path.join(f.root, "deploy/home"), { recursive: true });
  writeFileSync(path.join(f.root, "deploy/home/common.sh"), readFileSync("deploy/home/common.sh"));
  f.git("add", ".");
  f.git("commit", "--amend", "--no-edit");
  const older = f.git("rev-parse", "HEAD");
  f.state.runs[0].head_sha = older;
  writeFileSync(path.join(f.root, "change"), "second");
  f.git("commit", "-am", "second");
  const newer = f.git("rev-parse", "HEAD");
  f.git("update-ref", "refs/remotes/origin/main", newer);
  f.state.runs.push({ ...f.state.runs[0], id: 44, run_number: 8, head_sha: newer });
  const home = (sourceSha) =>
    preflight(
      {
        ...f.automatic(),
        sourceSha,
        home: true,
        live: older,
      },
      f.run,
    );
  assert.equal(home(older).tag, "home-v1.2.5");
  assert.equal(home(older).sha, newer);
  assert.equal(home(older).superseded, undefined);
  f.git("tag", "--no-sign", "home-v1.2.5", newer);
  assert.equal(home(older).superseded, true);
  assert.equal(home(newer).superseded, true);
  f.state.runs[1].conclusion = "failure";
  assert.equal(home(older).superseded, true);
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

test("the Home signer only signs this build and publication rechecks the serving Account", () => {
  const { sign, "home-publish": publish, "home-images": build } = workflow.jobs;
  assert.deepEqual(sign.needs, ["preflight", "home-images"]);
  assert.equal(sign.environment, undefined);
  assert.deepEqual(
    sign.steps.map(({ uses }) => uses?.split("@")[0]),
    ["actions/attest", undefined, "actions/upload-artifact"],
  );
  assert.doesNotMatch(JSON.stringify(sign), /checkout|ci-setup|npm|secrets\./);
  assert.equal(
    sign.steps[0].with["subject-digest"],
    "sha256:${{ needs.home-images.outputs.list }}",
  );
  assert.match(build.steps.find(({ id }) => id === "list").run, /home\/release.json/);
  assert.deepEqual(publish.needs, ["preflight", "home-images", "sign"]);
  for (const list of ["", "a".repeat(64)]) {
    assert.equal(
      runInNewContext(unwrap(sign.if), { needs: { "home-images": { outputs: { list } } } }),
      Boolean(list),
    );
  }
  for (const job of [sign, publish, workflow.jobs.account])
    assert.equal(job["continue-on-error"], undefined);
  const release = (change = {}, cancelled = false) =>
    runInNewContext(unwrap(publish.if), {
      cancelled: () => cancelled,
      needs: {
        preflight: { outputs: { home: "true" } },
        "home-images": { result: "success" },
        sign: { result: "success" },
        account: { result: "success" },
        ...change,
      },
    });
  assert.equal(release(), true);
  assert.equal(release({}, true), false);
  for (const job of ["home-images", "sign"])
    for (const result of ["skipped", "failure", "cancelled"])
      assert.equal(release({ [job]: { result } }), false, job + " " + result);
  assert.equal(release({ preflight: { outputs: {} } }), false);
  assert.equal(publish.permissions["id-token"], undefined);
  assert.match(publish.steps.at(-1).run, /publish-home.sh/);
  assert.equal(publish.steps[0].with["fetch-depth"], 0);
  assert.ok(!workflow.jobs["publish-insider"].needs.includes("sign"));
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

test("ignored paths exclude only documentation, CI and the website, preserving all desktop/APK source inputs", () => {
  const ignored = unreleasedPaths;
  const sourceFiles = execFileSync(
    "git",
    ["ls-files", "-z", "--", "apps", "packages", "scripts", "deploy", "patches"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const protectedFiles = [
    ...sourceFiles.filter(
      (file) =>
        file !== "packages/deployment-authority/src/released-api.ts" &&
        (!file.startsWith("apps/marketing/") || file === "apps/marketing/package.json"),
    ),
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
    "apps/marketing/privacy.html",
    "apps/marketing/vercel.json",
    "apps/marketing/src/support-address.test.ts",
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

test("an app is launched and checked with the tools of its own commit", () => {
  // Main's newer tools once refused the file helper of the app they checked.
  for (const name of ["build", "build-windows"]) {
    const refs = workflow.jobs[name].steps
      .filter((step) => step.uses?.startsWith("actions/checkout@"))
      .map((step) => step.with.ref);
    assert.deepEqual(refs, Array(2).fill("${{ needs.preflight.outputs.sha }}"), name);
  }
  const steps = workflow.jobs.build.steps;
  const checkout = steps.find((step) => step.name === "Checkout launch tooling");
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
  assert.deepEqual(windows.needs, ["preflight", "discover", "agent-phone"]);
  assert.equal(windows["timeout-minutes"], 150);
  assert.equal(phone["timeout-minutes"], 45);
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
    assert.equal(runs("true"), true, job);
    assert.equal(runs("false"), false, job);
    assert.equal(runs(undefined), false, job);
    assert.equal(runs("true", "true"), false, job);
    assert.equal(runs("true", "false", "true"), false, job);
  }
  // The pinned actions the Mac build and draft already trust, plus the reviewed Azure login.
  const trusted = new Set(
    [build, workflow.jobs.draft].flatMap((job) => job.steps.flatMap((step) => step.uses ?? [])),
  );
  trusted.add("azure/login@7184910d9eb2b1c5e48f7073824a90609bb9b6d6");
  // As the Mac build pinned it until it took its machine's own Java.
  trusted.add("actions/setup-java@816722acf8fd27c9d1e9ae6ee6085da07e0d44c1");
  for (const job of [phone, windows])
    for (const step of job.steps) if (step.uses) assert.ok(trusted.has(step.uses), step.uses);
  const setupGo = (job) => job.steps.find((step) => step.uses?.startsWith("actions/setup-go@"));
  assert.deepEqual(setupGo(windows).with, setupGo(build).with);
  const gradle = (job) =>
    job.steps.find((step) => step.name === "Cache Gradle dependencies for releases");
  assert.deepEqual(gradle(phone).with, gradle(build).with);
  assert.equal(gradle(phone).with["restore-keys"], undefined);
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
  const driver = steps[named("Compile the computer use driver")];
  assert.match(driver.run, /Cargo\.toml" \]; then[^]*exit 1/);
  assert.doesNotMatch(driver.run, /exit 0/);
  assert.equal(driver["continue-on-error"], undefined);
  // It compiles beside the installs, and the package build takes what it left.
  assert.ok(
    index((step) => step.wait === driver.id) < named("Build and sign Windows desktop"),
    "The package build must wait for the driver.",
  );
  const install = index((step) => step.run?.includes("stampReleaseVersion"));
  assert.match(steps[install].run, /^test "\$\(node -p process\.arch\)" = x64\nnode -e /);
  assert.ok(index((step) => step.uses === "./.github/actions/ci-setup") < install);
  // The Agent Phone comes from its own job and is verified against that job's receipt digest.
  const phoneDownload = index(
    (step) => step.with?.name === "agent-phone-${{ needs.preflight.outputs.channel }}",
  );
  const staged = named("Stage the signed Agent Phone");
  assert.ok(install < phoneDownload && phoneDownload < staged);
  assert.equal(
    steps[staged].env.OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256,
    "${{ needs.agent-phone.outputs.receipt_sha256 }}",
  );
  assert.match(steps[staged].run, /node scripts\/release-agent-phone\.cjs/);
  assert.equal(phone.outputs.receipt_sha256, "${{ steps.stage.outputs.receipt_sha256 }}");
  const phoneStage = phone.steps.find((step) => step.id === "stage");
  assert.match(
    phoneStage.run,
    /cmp "\$desktop\/agent-phone-release\.json" "\$web\/agent-phone-release\.json"/,
  );
  const phoneUpload = phone.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.deepEqual(phoneUpload.with, {
    name: "agent-phone-${{ needs.preflight.outputs.channel }}",
    path: "${{ runner.temp }}/agent-phone/",
    "if-no-files-found": "error",
  });
  assert.ok(
    phone.steps.findIndex((step) => step.run?.includes("stampReleaseVersion")) <
      phone.steps.findIndex((step) => step.name === "Build signed Agent Phone"),
  );
  // Launch tooling lies outside the source checkout.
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
    "${{ needs.agent-phone.outputs.receipt_sha256 }}",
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
  const upload = steps.find(
    (step) => step.with?.name === "desktop-windows-${{ needs.preflight.outputs.channel }}",
  );
  assert.deepEqual(upload.with, {
    name: "desktop-windows-${{ needs.preflight.outputs.channel }}",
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
test("the live Account moves only once its Beta is drafted, onto an image built beside the apps", () => {
  const { account, "account-image": ahead } = workflow.jobs;
  assert.deepEqual(account.needs, ["preflight", "discover", "draft", "account-image"]);
  const enabled = (
    draft,
    { skip = "false", reuse = "false", discover = "success", ...rest } = {},
  ) =>
    runInNewContext(unwrap(account.if), {
      needs: {
        preflight: { outputs: { channel: rest.channel ?? "beta", preview: "false" } },
        discover: { result: discover, outputs: { skip, reuse } },
        draft: { result: draft },
      },
      cancelled: () => rest.cancelled ?? false,
    });
  assert.equal(enabled("success"), true);
  // A build, a check or the draft failed: the live Account stays as it is.
  for (const result of ["failure", "skipped", "cancelled"])
    assert.equal(enabled(result), false, result);
  // Nothing to draft, because the Beta or its draft is already there.
  assert.equal(enabled("skipped", { skip: "true" }), true);
  assert.equal(enabled("skipped", { reuse: "true" }), true);
  assert.equal(enabled("skipped", { discover: "skipped" }), false);
  assert.equal(enabled("success", { channel: "stable" }), false);
  assert.equal(enabled("success", { cancelled: true }), false);

  // Built with the same source, version and stamp. Only `account` waits for it, and its `if` above
  // was answered without its result: a failure holds nothing back.
  assert.equal(ahead.steps.at(-1).run, 'bash .github/scripts/deploy-account.sh --build "$SHA"');
  assert.equal(ahead["continue-on-error"], true);
  for (const [name, job] of Object.entries(workflow.jobs))
    assert.equal([job.needs ?? []].flat().includes("account-image"), name === "account", name);
  for (const [name, value] of Object.entries(ahead.env)) assert.equal(account.env[name], value);
  const shared = account.steps.filter((step) => ahead.steps.some((own) => own.run === step.run));
  assert.ok(shared.some((step) => step.run?.includes("stampReleaseVersion")));
});
test("the draft holds both platforms, or the Mac alone for a Mac-only Stable", () => {
  const draft = workflow.jobs.draft;
  assert.deepEqual(draft.needs, ["preflight", "build", "build-windows"]);
  const enabled = (windows, build, buildWindows, homeImages = "success") =>
    Boolean(
      runInNewContext(unwrap(draft.if), {
        needs: {
          preflight: { outputs: { windows } },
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
    name: "desktop-${{ needs.preflight.outputs.channel }}",
    path: "${{ runner.temp }}/prepared",
  });
  assert.equal(macDownload.if, undefined);
  assert.deepEqual(windowsDownload.with, {
    name: "desktop-windows-${{ needs.preflight.outputs.channel }}",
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
test("a push caller can neither start release jobs nor demand extra permissions", () => {
  const caller = parseDocument(
    readFileSync(new URL("../workflows/home-release.yml", import.meta.url), "utf8"),
  ).toJS().jobs.home;
  const context = {
    github: {
      event_name: "push",
      repository: "steerlabs/opensteer",
      run_id: 42,
      ref: "refs/heads/rehearsal",
      event: {},
    },
    inputs: caller.with,
    cancelled: () => false,
    needs: Object.fromEntries(
      Object.keys(workflow.jobs).map((name) => [name, { result: "skipped", outputs: {} }]),
    ),
  };
  assert.equal(
    render(workflow.concurrency.group, { ...context, format }),
    "release-desktop-ignored-42",
  );
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const [scope, level] of Object.entries(job.permissions ?? workflow.permissions))
      assert.ok(
        caller.permissions[scope] === "write" || caller.permissions[scope] === level,
        name + " " + scope,
      );
    const parents = [job.needs ?? []].flat();
    for (const parent of parents) assert.equal(context.needs[parent]?.result, "skipped", name);
    // Unless the condition overrides the implicit success(), a skipped dependency skips this job.
    if (!parents.length || /(?:success|failure|always|cancelled)\(/u.test(job.if ?? ""))
      assert.equal(runInNewContext(unwrap(job.if ?? "true"), context), false, name);
  }
});

test("one Home builds while CI runs, only the newest waits and neither can move Account", () => {
  const wrapper = parseDocument(
    readFileSync(new URL("../workflows/home-release.yml", import.meta.url), "utf8"),
  ).toJS();
  assert.deepEqual(wrapper.on, {
    workflow_run: {
      ...workflow.on.workflow_run,
      workflows: ["CI", "Desktop release"],
      types: ["requested", "completed"],
    },
  });
  assert.equal(wrapper.jobs.home.uses, "./.github/workflows/release.yml");
  assert.deepEqual(wrapper.jobs.home.with, { home: true });
  const context = (id, sha) => ({ ...auto(id, { head_sha: sha }), inputs: { home: true } });
  const group = (id, sha) => render(workflow.concurrency.group, context(id, sha));
  assert.equal(group(1, "a"), group(2, "b"));
  const queue = concurrency();
  const releases = Array.from({ length: 34 }, (_, id) =>
    queue.release(id + 1, context(id, String(id))),
  );
  for (const release of releases) release.start();
  assert.equal(queue.cancelled.length, 32);
  releases[0].finish();
  assert.equal(releases[33].running(), true);
  assert.equal(group(1, "a"), group(2, "a"));
  assert.notEqual(group(1, "a"), render(workflow.concurrency.group, auto(1)));
  const { "home-images": build, draft } = workflow.jobs;
  assert.equal(build.needs, "preflight");
  assert.equal(workflow.jobs["account-image"].needs, "preflight");
  assert.ok(workflow.jobs.account.needs.includes("discover"));
  const gate = (job) =>
    job.steps.findIndex((step) => step.run === "node .github/scripts/release-plan.mjs wait-home");
  const ci = gate(build);
  const trial = build.steps.findIndex((step) => step.run?.includes("home-guard.sh"));
  assert.ok(trial > build.steps.findIndex((step) => step.run?.includes("home-images.sh build")));
  assert.ok(trial < ci);
  assert.equal(build.steps[trial].env, undefined);
  assert.ok(ci > build.steps.findIndex((step) => step.run?.includes("home-images.sh build")));
  assert.ok(ci < build.steps.findIndex((step) => step.run?.includes("home-images.sh stage")));
  assert.equal(build.steps[ci].id, "checks");
  for (const step of build.steps.slice(ci + 1)) {
    for (const ready of ["false", "true"])
      assert.equal(
        runInNewContext(unwrap(step.if), { steps: { checks: { outputs: { ready } } } }),
        ready === "true",
      );
  }
  assert.equal(gate(workflow.jobs.discover), -1);
  assert.equal(build.permissions.actions, "read");
  assert.equal(build.steps[ci].env.SOURCE_SHA, "${{ needs.preflight.outputs.sha }}");
  const homeContext = context(1, "a");
  homeContext.needs.preflight.outputs.home = "true";
  for (const job of [workflow.jobs.discover, workflow.jobs["account-image"]])
    assert.equal(runInNewContext(unwrap(job.if), homeContext), false);
  const desktop = context(2, "b");
  desktop.github.event.workflow_run.name = "Desktop release";
  desktop.github.event.workflow_run.event = "workflow_run";
  for (const job of [wrapper.jobs.home, workflow.jobs.preflight]) {
    assert.equal(runInNewContext(job.if, desktop), true);
    const failed = structuredClone(desktop.github);
    failed.event.workflow_run.conclusion = "failure";
    assert.equal(runInNewContext(job.if, { ...desktop, github: failed }), false);
  }
  const early = context(1, "a");
  early.github.event.action = "requested";
  early.github.event.workflow_run.name = "CI";
  early.github.event.workflow_run.conclusion = null;
  for (const job of [wrapper.jobs.home, workflow.jobs.preflight]) {
    assert.equal(runInNewContext(job.if, early), true);
    const refused = structuredClone(early.github);
    refused.event.workflow_run.head_repository.full_name = "someone/fork";
    assert.equal(runInNewContext(job.if, { ...early, github: refused }), false);
  }
  assert.equal(
    Boolean(runInNewContext(workflow.jobs.preflight.if, { ...early, inputs: {} })),
    false,
  );
  const enabled = (home) =>
    runInNewContext(unwrap(build.if), { needs: { preflight: { outputs: { home } } } });
  assert.equal(enabled("true"), true);
  assert.equal(enabled(""), false);

  assert.equal(build.steps[0].with.ref, "${{ needs.preflight.outputs.sha }}");
  assert.equal(
    build.steps.find((step) => step.run?.includes("home-images.sh stage")).env.GH_TOKEN,
    "${{ github.token }}",
  );
  for (const step of build.steps)
    if (!step.run?.includes("home-images.sh stage") && !step.run?.includes("wait-home"))
      assert.doesNotMatch(JSON.stringify(step), /github.token/);
  assert.doesNotMatch(JSON.stringify(build), /home-images-\$|home-images\/images\//);
  assert.equal(draft.needs.includes("home-images"), false);
  const name = draft.steps.find((step) => step.name === "Name the Home's images in the release");
  const download = draft.steps[draft.steps.indexOf(name) - 1];
  assert.equal(download["continue-on-error"], true);
  assert.match(download.run, /home-images.sh promote/);
  assert.equal(name.if, "steps.home.outcome == 'success' && steps.home.outputs.built == 'true'");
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
  assert.equal(runInNewContext(unwrap(workflow.jobs.account.if), previewContext), false);
  assert.equal(runInNewContext(workflow.jobs["account-image"].if, previewContext), false);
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

test("every workflow runs the Node the apps ship", () => {
  // `engines` would take the newest one GitHub has, which nothing here is tested with.
  const [, shipped] = /const nodeVersion = "([\d.]+)"/.exec(
    readFileSync(new URL("../../scripts/build-desktop-installer.ts", import.meta.url), "utf8"),
  );
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = readdirSync(root, { recursive: true }).filter((file) => /\.ya?ml$/.test(file));
  for (const file of files) {
    const named = readFileSync(path.join(root, file), "utf8").matchAll(/node-version(.*)/g);
    for (const [, value] of named) assert.equal(value, `: "${shipped}"`, file);
  }
});

test("the release workflow names no unreviewed signing tool", async () => {
  const { auditSigningInvocations } = await import("../../scripts/signing-invocation-guard.ts");
  assert.deepEqual(
    auditSigningInvocations([{ file: ".github/workflows/release.yml", source: text }]),
    [],
  );
});
