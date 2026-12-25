import { test } from "node:test";
import assert from "node:assert/strict";
import { jobTimeouts, timedOutLanes, validateResults } from "./ci-check.mjs";
import { allNativeMacTasks, lanes, nativeMacMatrix } from "./ci-changes.mjs";
import { browserShards } from "./ci-sharding.mjs";
/** A plan and the `needs` its run produced, every selected lane green, every other skipped. */
function run({ on = ["lint"], tasks = [], tests = [], integration = [], whole = false } = {}) {
  const selected = Object.fromEntries(
    lanes.map((k) => [k, k === "native-mac" ? tasks.length > 0 : on.includes(k)]),
  );
  const lane = selected["browser-journeys"];
  const browser = { chromium: lane, extension: lane, web: lane };
  const shards = {
    tests: tests.length ? 2 : 0,
    integration: integration.length ? 1 : 0,
    "browser-journeys": browserShards(browser),
  };
  const plan = {
    version: 2,
    nativeMac: tasks,
    files: { tests, integration },
    whole: { tests: whole, integration: whole },
    shards,
    browser,
    lanes: selected,
  };
  const range = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => i + 1));
  const needs = {
    changes: {
      result: "success",
      outputs: {
        ...Object.fromEntries(lanes.map((k) => [k, String(selected[k])])),
        "native-mac-tasks": JSON.stringify(nativeMacMatrix(tasks)),
        "tests-shards": range(shards.tests),
        "integration-shards": range(shards.integration),
        "browser-shards": range(shards["browser-journeys"]),
        ...Object.fromEntries(
          Object.entries(browser).map(([part, chosen]) => [`browser-${part}`, String(chosen)]),
        ),
      },
    },
    ...Object.fromEntries(lanes.map((k) => [k, { result: selected[k] ? "success" : "skipped" }])),
  };
  return { plan, needs };
}
const docs = run();
const unit = run({ on: ["lint", "build-types", "tests"], tests: ["a.test.ts"] });
const everything = run({
  on: lanes,
  tasks: allNativeMacTasks,
  tests: ["a.test.ts"],
  integration: ["b.integration.test.ts"],
  whole: true,
});
test("explicit skips pass on PRs and main pushes", () => {
  for (const event of ["pull_request", "push"]) {
    assert.doesNotThrow(() => validateResults(docs.plan, docs.needs, event));
    assert.doesNotThrow(() => validateResults(unit.plan, unit.needs, event));
  }
});
test("the browser job's parts, its shards and what the run was told agree", () => {
  const web = run({ on: ["lint", "build-types", "browser-journeys"] });
  assert.doesNotThrow(() => validateResults(web.plan, web.needs, "pull_request"));
  const less = structuredClone(web);
  less.plan.browser.web = false;
  // The plan alone, or the workflow alone, cannot leave the journeys out.
  assert.throws(() => validateResults(less.plan, less.needs, "pull_request"), /browser parts/);
  less.needs.changes.outputs["browser-web"] = "false";
  assert.throws(() => validateResults(less.plan, less.needs, "pull_request"), /browser parts/);
  less.plan.shards["browser-journeys"] = 2;
  less.needs.changes.outputs["browser-shards"] = "[1,2]";
  assert.doesNotThrow(() => validateResults(less.plan, less.needs, "pull_request"));
  const full = structuredClone(everything);
  full.plan.browser.extension = false;
  full.needs.changes.outputs["browser-extension"] = "false";
  assert.throws(() => validateResults(full.plan, full.needs, "schedule"), /partial suites/);
});
test("a selected lane that skipped, failed or is missing fails Check", () => {
  for (const lane of ["tests", "build-types"])
    for (const result of ["failure", "cancelled", "skipped"])
      assert.throws(() =>
        validateResults(unit.plan, { ...unit.needs, [lane]: { result } }, "pull_request"),
      );
  const missing = { ...everything.needs };
  delete missing["native-windows"];
  assert.throws(() => validateResults(everything.plan, missing, "schedule"));
  assert.throws(() =>
    validateResults(
      { ...docs.plan, lanes: { ...docs.plan.lanes, tests: true } },
      docs.needs,
      "pull_request",
    ),
  );
});
test("a lane cut at its time limit says so; other cancellations say they were cancelled", () => {
  const job = (name, minutes, conclusion = "cancelled") => ({
    name,
    conclusion,
    started_at: "2026-11-15T15:23:05Z",
    completed_at: new Date(Date.parse("2026-11-15T15:23:05Z") + minutes * 60_000).toISOString(),
  });
  const limits = { "build-types": 7, tests: 9, "native-mac (iphone)": 6 };
  const timedOut = timedOutLanes(
    [
      job("build-types", 7),
      job("tests (2)", 3),
      job("native-mac (iphone)", 6),
      job("integration (1)", 11, "failure"),
    ],
    limits,
  );
  assert.deepEqual(
    [...timedOut],
    [
      ["build-types", "build-types exceeded its 7-minute time limit"],
      ["native-mac", "native-mac (iphone) exceeded its 6-minute time limit"],
    ],
  );
  const cut = structuredClone(unit.needs);
  cut["build-types"] = { result: "cancelled" };
  cut.tests = { result: "cancelled" };
  assert.throws(
    () => validateResults(unit.plan, cut, "push", undefined, { timedOut }),
    /^Error: build-types exceeded its 7-minute time limit; tests was cancelled before it finished$/,
  );
});
test("detector failures, missing outputs and an old plan fail Check", () => {
  assert.throws(() =>
    validateResults(docs.plan, { ...docs.needs, changes: { result: "failure" } }, "pull_request"),
  );
  assert.throws(() => validateResults({ ...docs.plan, detectionError: true }, docs.needs, "push"));
  assert.throws(() => validateResults({ ...docs.plan, version: 1 }, docs.needs, "push"));
  const r = structuredClone(docs.needs);
  delete r.changes.outputs.tests;
  assert.throws(() => validateResults(docs.plan, r, "pull_request"));
  assert.throws(() => validateResults(docs.plan, docs.needs, undefined), /Unknown CI event/);
});
test("shard outputs agree with the planned files", () => {
  const wrongCount = structuredClone(unit.needs);
  wrongCount.changes.outputs["tests-shards"] = "[1,2,3,4]";
  assert.throws(() => validateResults(unit.plan, wrongCount, "pull_request"), /tests-shards/);
  // A selected lane needs files, and files need the lane.
  assert.throws(
    () =>
      validateResults({ ...unit.plan, files: { tests: [], integration: [] } }, unit.needs, "push"),
    /tests-shards/,
  );
  const quiet = structuredClone(docs);
  quiet.plan.files.tests = ["a.test.ts"];
  assert.throws(() => validateResults(quiet.plan, quiet.needs, "push"), /tests-shards/);
});
test("Check holds the native-mac task list to the plan", () => {
  const iphone = run({ tasks: ["iphone"] });
  assert.doesNotThrow(() => validateResults(iphone.plan, iphone.needs, "pull_request"));
  const widened = structuredClone(iphone.needs);
  widened.changes.outputs["native-mac-tasks"] = JSON.stringify(
    nativeMacMatrix(["iphone", "passwords-tests"]),
  );
  assert.throws(() => validateResults(iphone.plan, widened, "pull_request"), /native-mac-tasks/);
  const missing = structuredClone(iphone.needs);
  delete missing.changes.outputs["native-mac-tasks"];
  assert.throws(() => validateResults(iphone.plan, missing, "pull_request"), /native-mac-tasks/);
  assert.throws(
    () => validateResults({ ...iphone.plan, nativeMac: [] }, iphone.needs, "pull_request"),
    /native-mac-tasks/,
  );
  // The lane flag must agree with the task list, even when the output matches it.
  const quiet = structuredClone(iphone);
  quiet.plan.lanes["native-mac"] = false;
  quiet.needs.changes.outputs["native-mac"] = "false";
  assert.throws(() => validateResults(quiet.plan, quiet.needs, "pull_request"), /native-mac-tasks/);
});
test("scheduled and manual runs forbid skipped lanes, tasks and partial suites", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.doesNotThrow(() => validateResults(everything.plan, everything.needs, event));
    assert.throws(() => validateResults(unit.plan, unit.needs, event), /forbid/);
    const someTasks = run({
      ...everything,
      on: lanes,
      tasks: ["iphone"],
      tests: ["a.test.ts"],
      integration: ["b.integration.test.ts"],
      whole: true,
    });
    assert.throws(
      () => validateResults(someTasks.plan, someTasks.needs, event),
      /native-mac tasks/,
    );
    const partial = structuredClone(everything);
    partial.plan.whole.integration = false;
    assert.throws(() => validateResults(partial.plan, partial.needs, event), /partial suites/);
  }
  // Main pushes select like PRs, natives included.
  assert.doesNotThrow(() => validateResults(unit.plan, unit.needs, "push"));
});
test("an unchanged scheduled run still enforces lint policy guards", () => {
  const unchanged = { ...docs.plan, unchangedSince: "a".repeat(40) };
  const needs = docs.needs;
  const sha = "a".repeat(40);
  assert.doesNotThrow(() => validateResults(unchanged, needs, "schedule", sha));
  // The commit it vouches for must be the one this run is on.
  assert.throws(
    () => validateResults(unchanged, needs, "schedule", "b".repeat(40)),
    /Only a scheduled run/,
  );
  for (const event of ["push", "workflow_dispatch", "pull_request"])
    assert.throws(() => validateResults(unchanged, needs, event, sha), /Only a scheduled run/);
  const partly = structuredClone(needs);
  partly.changes.outputs.lint = "false";
  partly.lint = { result: "skipped" };
  assert.throws(
    () =>
      validateResults(
        { ...unchanged, lanes: { ...unchanged.lanes, lint: false } },
        partly,
        "schedule",
        sha,
      ),
    /Only a scheduled run/,
  );
});

test("Swift cache key generation fails when source enumeration fails", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { parse } = await import("yaml");
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const script = workflow.jobs["native-mac"].steps.find((step) => step.id === "swift").run;
  const directory = mkdtempSync(join(tmpdir(), "swift-cache-key-"));
  try {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    for (const command of ["swift", "xcodebuild", "xcrun"])
      writeFileSync(join(bin, command), "#!/bin/sh\necho toolchain\n", { mode: 0o755 });
    const git = join(bin, "git");
    const output = join(directory, "output");
    const run = () =>
      spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: output,
          SWIFT_INPUTS: "packages/apple-data",
        },
        encoding: "utf8",
      });
    writeFileSync(git, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.notEqual(run().status, 0);
    writeFileSync(git, "#!/bin/sh\necho tracked-input\n", { mode: 0o755 });
    assert.equal(run().status, 0);
    assert.match(readFileSync(output, "utf8"), /^inputs=[a-f0-9]{64}$/m);
    const empty = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: directory,
        GITHUB_OUTPUT: output,
        SWIFT_INPUTS: "",
      },
      encoding: "utf8",
    });
    assert.notEqual(empty.status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("every native-mac task names inputs that exist", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const config = JSON.parse(readFileSync(".github/scripts/ci-native-mac.json", "utf8"));
  assert.ok(config.tasks.length > 0);
  assert.equal(config.tasks.filter((task) => task.lane).length, 1);
  for (const { task, timeout, swift, scripts = [], extra = [] } of config.tasks) {
    assert.ok(Number.isInteger(timeout) && timeout >= 3, `${task} timeout`);
    assert.ok(swift.length > 0, `${task} names no Swift inputs`);
    for (const path of [...swift, ...scripts, ...extra, ...config.ciInputs])
      assert.ok(existsSync(path), `${task}: ${path} does not exist`);
  }
});

async function ciConfig() {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  return {
    workflow: parse(readFileSync(".github/workflows/ci.yml", "utf8")),
    setup: parse(readFileSync(".github/actions/ci-setup/action.yml", "utf8")),
    runner: JSON.parse(readFileSync("apps/runner/package.json", "utf8")),
  };
}

test("Go caches restore explicitly and only successful compiling shards publish", async () => {
  const { workflow, setup } = await ciConfig();
  const go = setup.runs.steps.find((s) => s.uses?.startsWith("actions/setup-go@"));
  assert.equal(go.with.cache, false);
  assert.equal(setup.inputs.go.default, "true");
  assert.equal(go.if, "inputs.go == 'true'");
  assert.equal(setup.runs.steps.find((s) => s.id === "go-paths").if, go.if);
  assert.equal(setup.runs.steps.find((s) => s.id === "go-cache").if, go.if);
  for (const name of ["lint", "build-types"])
    assert.equal(
      workflow.jobs[name].steps.find((s) => s.uses === "./.github/actions/ci-setup").with.go,
      "false",
    );
  assert.equal(
    workflow.jobs.Check.steps.find((s) => s.uses === "./.github/actions/ci-setup"),
    undefined,
  );
  for (const name of ["tests", "integration"])
    assert.notEqual(
      workflow.jobs[name].steps.find((s) => s.uses === "./.github/actions/ci-setup").with?.go,
      "false",
    );

  const restore = setup.runs.steps.find(
    (s) => s.id === "go-cache" && s.uses?.startsWith("actions/cache/restore@"),
  );
  assert.ok(restore);
  assert.match(restore.with.key, /go-compiler-v2/);
  assert.match(restore.with.key, /runner.os/);
  assert.match(restore.with.key, /runner.arch/);
  assert.match(restore.with.key, /version/);
  assert.match(restore.with.key, /go\.mod.*go\.sum/);
  // One entry for each state of the Go sources. One for each commit filled the repository's 10 GB
  // of caches, and GitHub threw out Gradle's: every Android job then built from nothing.
  assert.match(restore.with.key, /hashFiles\('apps\/\*\*\/\*\.go'\)/);
  assert.doesNotMatch(restore.with.key, /github\.(sha|ref|run)/);
  assert.ok(restore.with["restore-keys"]);
  const pnpmRestore = setup.runs.steps.find(
    (s) => s.id === "pnpm-cache" && s.uses?.startsWith("actions/cache/restore@"),
  );
  const pnpmSave = setup.runs.steps.find(
    (s) => s.uses?.startsWith("actions/cache/save@") && s.with?.key?.includes("pnpm-cache"),
  );
  assert.ok(pnpmRestore);
  assert.ok(pnpmSave);
  assert.match(pnpmSave.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(pnpmSave.if, /steps\.pnpm-cache\.outputs\.cache-hit != 'true'/);
  const gradleRestore = workflow.jobs.android.steps.find(
    (s) => s.id === "gradle-cache" && s.uses?.startsWith("actions/cache/restore@"),
  );
  const gradleSave = workflow.jobs.android.steps.find(
    (s) => s.uses?.startsWith("actions/cache/save@") && s.with?.key?.includes("gradle-cache"),
  );
  assert.ok(gradleRestore);
  assert.ok(gradleSave);
  assert.match(gradleSave.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(gradleSave.if, /steps\.gradle-cache\.outputs\.cache-hit != 'true'/);
  // One entry serves both apps, so only a run that built both writes it.
  for (const task of ["agent-phone", "mobile-android"])
    assert.ok(gradleSave.if.includes(`needs.changes.outputs.${task} != 'false'`), task);
  assert.doesNotMatch(gradleRestore.with.key, /needs\.changes/);
  const writers = [];
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps) {
      if (
        !step.uses?.startsWith("actions/cache/save@") ||
        step.with?.key !== "${{ steps.setup.outputs.go-cache-key }}"
      )
        continue;
      writers.push(name);
      assert.match(step.if, /success\(\)/);
      assert.match(step.if, /matrix.shard == 1/);
      assert.match(step.if, /cache-hit != 'true'/);
      assert.match(step.if, /github\.ref == 'refs\/heads\/main'/);
      assert.equal(step.with.key, "${{ steps.setup.outputs.go-cache-key }}");
      assert.equal(step.with.path, "${{ steps.setup.outputs.go-cache-paths }}");
      const earlier = job.steps.slice(0, job.steps.indexOf(step));
      assert.ok(earlier.some((s) => /pnpm exec vitest run|pnpm test:integration/.test(s.run)));
      assert.ok(earlier.some((s) => /ziphash/.test(s.run) && /-d'/.test(s.run)));
      if (name === "integration") assert.match(step.if, /needs.changes.outputs.tests == 'false'/);
    }
  }
  assert.deepEqual(writers.sort(), ["integration", "tests"]);
});

test("no workflow keeps a second copy of the pnpm store with setup-node", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  for (const name of readdirSync(".github/workflows")) {
    const { jobs } = parse(readFileSync(`.github/workflows/${name}`, "utf8"));
    for (const [id, job] of Object.entries(jobs))
      for (const step of job.steps ?? [])
        assert.notEqual(step.with?.cache, "pnpm", `${name} ${id}`);
  }
});

test("public Go proxy fallback is a quoted environment value and tests bypass result caching", async () => {
  const { setup, runner } = await ciConfig();
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(".github/actions/ci-setup/action.yml", "utf8");
  assert.match(source, /GOPROXY: ["']https:\/\/proxy.golang.org\|direct["']/);
  assert.ok(
    setup.runs.steps.some(
      (s) =>
        s.run?.includes("GOPROXY=$GOPROXY") && s.env.GOPROXY === "https://proxy.golang.org|direct",
    ),
  );
  assert.doesNotMatch(source, /GOSUMDB|GOPRIVATE|GONOSUMDB|GONOPROXY/);
  assert.match(runner.scripts["test:native-fs"], /test -count=1 -timeout=2m \.\/\.\.\.$/);
});

test("Go helpers execute once on shard one, fail the lane and Check, and upload their logs", async () => {
  const { workflow } = await ciConfig();
  const job = workflow.jobs.tests;
  const steps = job.steps.filter((s) => s.run?.includes("test:native-fs"));
  assert.equal(steps.length, 1);
  const step = steps[0];
  assert.equal(step.if, "matrix.shard == 1");
  assert.equal(step["continue-on-error"], undefined);
  assert.equal(job["continue-on-error"], undefined);
  assert.match(step.run, /set -o pipefail/);
  assert.match(step.run, /test:native-fs 2>&1 \| tee "\$RUNNER_TEMP\/evidence\/native-fs.log"/);
  const bridgeSteps = job.steps.filter((s) => s.run?.includes("test:iphone-bridge"));
  assert.deepEqual(bridgeSteps, steps);
  assert.match(
    step.run,
    /test:iphone-bridge 2>&1 \| tee "\$RUNNER_TEMP\/evidence\/iphone-bridge.log"/,
  );
  assert.doesNotMatch(step.run, /\|\| true/);
  assert.ok(workflow.jobs.Check.needs.includes("tests"));
  assert.ok(job.steps.some((s) => s.if === "always()" && s.with?.path.includes("evidence")));
  const builds = job.steps.find((s) => s.run?.includes("build:native-fs"));
  assert.equal(builds.if, undefined);
  for (const command of ["build:native-fs", "build:native-fs:test", "build:process-supervisor"])
    assert.ok(builds.run.includes(command));
  assert.ok(job.steps.every((s) => !/pnpm pretest/.test(s.run)));
  // validateResults' failing matrix-lane regression above proves the Check side.
});

test("main pushes have independent commit groups while PRs cancel only their own older runs", async () => {
  const { workflow } = await ciConfig();
  const { runInNewContext } = await import("node:vm");
  const expand = (value, github) =>
    value.replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
      String(runInNewContext(expression, { github })),
    );
  const group = (event_name, sha, ref = "refs/heads/main", number) =>
    expand(workflow.concurrency.group, {
      event_name,
      sha,
      ref,
      event: { pull_request: { number } },
    });
  assert.notEqual(group("push", "a"), group("push", "b"));
  assert.equal(group("push", "a"), "ci-a-push");
  assert.equal(group("pull_request", "a", "refs/pull/12/merge", 12), "ci-12-pull_request");
  assert.equal(group("pull_request", "b", "refs/pull/12/merge", 12), "ci-12-pull_request");
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.equal(group(event, "a"), `ci-a-${event}`);
    assert.notEqual(group(event, "a"), group("push", "a"));
    assert.equal(
      expand(workflow.concurrency["cancel-in-progress"], { event_name: event }),
      "false",
    );
  }
  assert.equal(expand(workflow.concurrency["cancel-in-progress"], { event_name: "push" }), "false");
  assert.equal(
    expand(workflow.concurrency["cancel-in-progress"], { event_name: "pull_request" }),
    "true",
  );
});

test("release native proof and release builds share a toolchain; release caches exclude signing inputs", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const { workflow } = await ciConfig();
  const release = parse(readFileSync(".github/workflows/release.yml", "utf8"));
  const [native] = nativeMacMatrix(["release-native"]);
  assert.equal(release.jobs.build["runs-on"], native.runner);
  assert.equal(release.jobs.build.env.DEVELOPER_DIR, native.xcode);
  assert.equal(workflow.jobs["native-mac"]["runs-on"], "${{ matrix.runner }}");
  // Releases wait for main's full CI; the account-wide macOS limit already caps it.
  assert.equal(workflow.jobs["native-mac"].strategy["max-parallel"], undefined);
  const postgresRestore = release.jobs.build.steps.find(
    (step) => step.id === "postgres-cache" && step.uses?.startsWith("actions/cache/restore@"),
  );
  const postgresPrepare = release.jobs.build.steps.find((step) => step.id === "postgres-prepare");
  const postgresSave = release.jobs.build.steps.find((step) =>
    step.uses?.startsWith("actions/cache/save@"),
  );
  assert.ok(postgresRestore);
  assert.ok(postgresPrepare);
  assert.ok(postgresSave);
  assert.match(postgresRestore.if, /hashFiles\('scripts\/desktop-postgres-macos\.ts'\) != ''/);
  assert.match(postgresPrepare.if, /hashFiles\('scripts\/desktop-postgres-macos\.ts'\) != ''/);
  assert.match(postgresSave.if, /hashFiles\('scripts\/desktop-postgres-macos\.ts'\) != ''/);
  assert.match(postgresRestore.with.key, /^release-only-postgres-v3-/u);
  assert.match(postgresRestore.with.key, /toolchain/u);
  assert.match(postgresRestore.with.key, /hashFiles\('scripts\/desktop-postgres-macos\.ts'\)/u);
  assert.doesNotMatch(postgresRestore.with.key, /release\.yml/u);
  assert.equal(postgresRestore.with["restore-keys"], undefined);
  assert.deepEqual(postgresRestore.with.path.trim().split("\n"), [
    "${{ runner.temp }}/macos-build/postgres",
    "${{ runner.temp }}/macos-build/postgres-17",
    "${{ runner.temp }}/macos-build/postgres-proof.json",
  ]);
  assert.equal(postgresSave.with.path, postgresRestore.with.path);
  assert.equal(postgresSave.with.key, "${{ steps.postgres-cache.outputs.cache-primary-key }}");
  assert.ok(
    release.jobs.build.steps.indexOf(postgresRestore) <
      release.jobs.build.steps.indexOf(postgresPrepare) &&
      release.jobs.build.steps.indexOf(postgresPrepare) <
        release.jobs.build.steps.indexOf(postgresSave) &&
      release.jobs.build.steps.indexOf(postgresSave) <
        release.jobs.build.steps.findIndex(
          (step) => step.name === "Sign, notarize and staple desktop",
        ),
  );
  assert.ok(!JSON.stringify(postgresPrepare).includes("secrets."));
  const signStep = release.jobs.build.steps.find(
    (step) => step.name === "Sign, notarize and staple desktop",
  );
  assert.equal(
    signStep?.env?.OPENSTEER_RELEASE_POSTGRES_CACHE_HIT,
    "${{ steps.postgres-prepare.outputs.ready }}",
  );
  const cachesOf = (job) => job.steps.filter((step) => step.uses?.startsWith("actions/cache@"));
  assert.equal(cachesOf(release.jobs.build).length, 3);
  // Gradle runs in the Agent Phone's own job.
  const caches = [...cachesOf(release.jobs.build), ...cachesOf(release.jobs["agent-phone"])];
  const fingerprint = release.jobs.build.steps.find((step) => step.id === "native-cache");
  assert.equal(fingerprint?.env?.OPENSTEER_APPLE_TEAM_ID, "${{ vars.APPLE_TEAM_ID }}");
  const builderBase = parse(readFileSync("apps/desktop/electron-builder.base.yml", "utf8"));
  assert.ok(builderBase.mac.signIgnore.includes("\\.pak$"));
  assert.ok(
    new RegExp(builderBase.mac.signIgnore.at(-1)).test(
      "Electron Framework/Resources/en.lproj/locale.pak",
    ),
  );
  for (const cache of caches) {
    assert.match(cache.with.key, /^release-only-/u);
    if (cache.with.key.startsWith("release-only-native-")) {
      assert.match(cache.with.key, /steps.native-cache.outputs/u);
      assert.match(cache.with.path, /native-products\/(computer-use|passwords|dictation)\//u);
      assert.match(cache.if, /steps.native-cache.outputs/u);
    } else {
      assert.match(cache.with.key, /java/u);
      assert.match(cache.with.key, /hashFiles/u);
      assert.doesNotMatch(cache.with.key, /release\.yml/u);
    }
    assert.equal(cache.with["restore-keys"], undefined);
  }
  assert.deepEqual(
    caches.map((cache) => cache.with.path.trim().split("\n")),
    [
      [
        "${{ runner.temp }}/native-products/computer-use/${{ steps.native-cache.outputs.computer-use }}",
      ],
      ["${{ runner.temp }}/native-products/passwords/${{ steps.native-cache.outputs.passwords }}"],
      ["${{ runner.temp }}/native-products/dictation/${{ steps.native-cache.outputs.dictation }}"],
      ["~/.gradle/caches/modules-2", "~/.gradle/wrapper/dists"],
    ],
  );
});

test("real-browser command fails its existing job and Check and uploads inventories", async () => {
  const { readFileSync } = await import("node:fs");
  const { workflow } = await ciConfig();
  const job = workflow.jobs["browser-journeys"];
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job["continue-on-error"], undefined);
  const steps = job.steps.filter((step) => /pnpm test:browser/.test(step.run));
  assert.equal(steps.length, 1);
  const step = steps[0];
  assert.equal(step["continue-on-error"], undefined);
  assert.match(step.run, /set -o pipefail/);
  assert.doesNotMatch(step.run, /\|\| true/);
  assert.match(step.run, /vitest list --config vitest.browser.config.ts/);
  for (const flag of [
    "--reporter=junit",
    "--reporter=json",
    "--reporter=./scripts/ci-inventory-reporter.ts",
  ])
    assert.ok(step.run.includes(flag), flag);
  assert.equal(step.env.CI_LANE, "browser");
  // Each shard runs its share of the browser files and of the web journeys, and Check reads both.
  assert.equal(job.strategy.matrix.shard, "${{ fromJSON(needs.changes.outputs.browser-shards) }}");
  assert.equal(job.strategy["fail-fast"], false);
  assert.match(
    step.run,
    /pnpm test:browser --shard=\$\{\{ matrix.shard \}\}\/\$\{\{ strategy.job-total \}\}/,
  );
  assert.equal(step.env.CI_SHARD, "${{ matrix.shard }}");
  const journeys = job.steps.filter((entry) => /test:journeys/.test(entry.run ?? ""));
  assert.equal(journeys.length, 1);
  assert.match(journeys[0].run, /set -o pipefail/);
  assert.match(
    journeys[0].run,
    /test:journeys --shard \$\{\{ matrix.shard \}\}\/\$\{\{ strategy.job-total \}\} .*--inventory "\$RUNNER_TEMP\/evidence\/journeys-\$\{\{ matrix.shard \}\}.inventory.json"/,
  );
  // Each part runs unless the plan left it out by name: a missing output runs it.
  assert.equal(step.if, "needs.changes.outputs.browser-chromium != 'false'");
  assert.equal(journeys[0].if, "needs.changes.outputs.browser-web != 'false'");
  assert.equal(
    job.steps.find((entry) => /browser-extension test:integration/.test(entry.run ?? "")).if,
    "matrix.shard == 1 && needs.changes.outputs.browser-extension != 'false'",
  );
  // One way journeys run: no step calls a single journey's script.
  assert.ok(job.steps.every((entry) => !/@opensteer\/web test:(?!journeys)/.test(entry.run ?? "")));
  assert.ok(
    job.steps.indexOf(step) >
      job.steps.findIndex((entry) => entry.uses === "./.github/actions/ci-browser"),
  );
  assert.ok(workflow.jobs.Check.needs.includes("browser-journeys"));
  assert.ok(
    job.steps.some((entry) => entry.if === "always()" && entry.with?.path.includes("evidence")),
  );
  for (const lane of ["browser-journeys", "tests", "integration", "native-mac"]) {
    const uploads = workflow.jobs[lane].steps.filter((entry) =>
      entry.uses?.startsWith("actions/upload-artifact@"),
    );
    assert.equal(uploads.length, 1, lane);
    assert.equal(uploads[0].if, "always()", lane);
    assert.equal(uploads[0].with.path.trim(), "${{ runner.temp }}/evidence", lane);
  }
  const aggregate = readFileSync("scripts/ci-check.ts", "utf8");
  assert.match(
    aggregate,
    /read\(`browser-journeys-\$\{i \+ 1\}`, `\$\{name\}-\$\{i \+ 1\}.inventory.json`\)/,
  );
  // A lane's test code writes into its own evidence; merged artifacts would let it forge the plan.
  const download = workflow.jobs.Check.steps.find((entry) =>
    entry.uses?.startsWith("actions/download-artifact@"),
  );
  assert.equal(download.with["merge-multiple"], undefined);
  assert.match(aggregate, /read\("plan", "ci-plan.json"\)/);
  assert.match(aggregate, /checkInventories\(browser, count, "browser"\)/);
  assert.match(aggregate, /checkInventories\(journeys, count, "journeys"\)/);
  assert.match(aggregate, /plan\.shards\["browser-journeys"\]/);
  assert.match(aggregate, /realBrowserTests/);
  assert.match(aggregate, /webJourneys/);
});
test("the release-gating verification ignores only the named lanes' results", () => {
  const red = structuredClone(everything.needs);
  red["native-windows"] = { result: "failure" };
  const ignore = new Set(["native-windows"]);
  assert.throws(() => validateResults(everything.plan, red, "schedule"), /native-windows/);
  assert.doesNotThrow(() => validateResults(everything.plan, red, "schedule", "", { ignore }));
  // Another lane still fails it, and a full run must still select the ignored lane.
  red.tests = { result: "failure" };
  assert.throws(() => validateResults(everything.plan, red, "schedule", "", { ignore }), /tests/);
  const skipped = structuredClone(everything);
  skipped.plan.lanes["native-windows"] = false;
  skipped.needs.changes.outputs["native-windows"] = "false";
  skipped.needs["native-windows"] = { result: "skipped" };
  assert.throws(
    () => validateResults(skipped.plan, skipped.needs, "schedule", "", { ignore }),
    /forbid skips/,
  );
});

test("Check runs directly under node without pnpm install and reads ci.yml's limits as yaml does", async () => {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const { importClosure, importEdges } = await import("./ci-imports.mjs");
  const { workflow } = await ciConfig();
  const raw = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.deepEqual(
    jobTimeouts(raw),
    Object.fromEntries(
      Object.entries(workflow.jobs).flatMap(([name, job]) =>
        typeof job["timeout-minutes"] === "number" ? [[name, job["timeout-minutes"]]] : [],
      ),
    ),
  );
  const steps = workflow.jobs.Check.steps;
  assert.ok(steps.every((step) => step.uses !== "./.github/actions/ci-setup"));
  assert.ok(steps.every((step) => !(step.run ?? "").includes("pnpm")));
  // Every module scripts/ci-check.ts reaches must use only Node built-ins (no npm packages).
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .slice(0, -1)
    .split("\0");
  const edges = importEdges(tracked, (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  });
  for (const file of importClosure(["scripts/ci-check.ts"], edges.files)) {
    const bare = (edges.packages.get(file) ?? []).filter((name) => !name.startsWith("node:"));
    assert.deepEqual(bare, [], `${file} must not import npm packages`);
  }
  // And plain Node loads that closure (`.ts` specifiers, erasable syntax): with no evidence,
  // the first thing to fail is reading the plan.
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, ["scripts/ci-check.ts", "/nonexistent"], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_SHA: "0" },
  });
  assert.match(result.stderr, /ENOENT[^\n]*plan-0\/ci-plan\.json/);
});
