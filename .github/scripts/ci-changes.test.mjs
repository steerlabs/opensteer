import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  allNativeMacTasks,
  androidTaskOutputs,
  darwinTask,
  decide,
  detect,
  laneUniverse,
  lanes,
  lastFullRunSha,
  leftOut,
  lockfileChanges,
  nativeMacMatrix,
  parseDiff,
  readGraph,
} from "./ci-changes.mjs";
import { importEdges, workspaceEdges } from "./ci-imports.mjs";
import { browserParts } from "./ci-sharding.mjs";
import { darwinOnlyTests, realBrowserTests, testExtraInputs } from "./ci-test-files.mjs";

// A small repository: core <- protocol <- host, web; leaf stands alone.
const fixtureGraph = [
  { name: "core", dir: "packages/core", deps: [], coverage: [] },
  { name: "protocol", dir: "packages/protocol", deps: ["core"], coverage: [] },
  { name: "host", dir: "apps/host", deps: ["protocol"], coverage: ["integration"] },
  { name: "web", dir: "apps/web", deps: ["protocol"], coverage: ["browser-journeys"] },
  { name: "leaf", dir: "packages/leaf", deps: [], coverage: [] },
];
const lock = (web) =>
  [
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    devDependencies:",
    "      vitest: 4.1.10",
    "",
    "  apps/web:",
    "    dependencies:",
    `      react: ${web}`,
    "",
    "packages:",
    "",
    `  react@${web}: {}`,
    "",
  ].join("\n");
const fixtureFiles = {
  "packages/core/src/index.ts": "export const core = 1;",
  "packages/core/src/index.test.ts": 'import { core } from "./index.js";',
  "packages/protocol/src/index.ts": 'import { core } from "core";',
  "packages/protocol/src/index.test.ts": 'import "./index.js";',
  "apps/host/src/main.ts":
    'import "protocol";\nimport { helper } from "../../../scripts/helper.js";',
  "apps/host/src/main.test.ts": 'import "./main.js";',
  "apps/host/src/store.integration.test.ts": 'import "./main.js";',
  "apps/web/src/app.ts": "export {};",
  "apps/web/src/app.test.ts": 'import "./app.js";',
  "packages/leaf/src/leaf.ts": "export {};",
  "packages/leaf/src/leaf.test.ts": 'import "./leaf.js";',
  "scripts/helper.ts": "export const helper = 1;",
  "scripts/tool.ts": "export {};",
  "scripts/test-integration.ts": 'import { run } from "./run.js";',
  "scripts/run.ts": "export const run = 1;",
  // A root guard imports no workspace: it runs whenever the unit lane does.
  "tests/guard.test.ts": 'import { readFileSync } from "node:fs";',
  "tests/host-flow.test.ts": 'import "../apps/host/src/main.js";',
  "tests/tool.test.ts": 'import "../scripts/tool.js";\nimport "../packages/leaf/src/leaf.js";',
  "tests/prettier.test.ts": 'readFileSync(".prettierignore", "utf8");\nimport "web";',
  "tests/team.test-support.ts": 'import "host";',
  "tests/team.integration.test.ts": 'import "./team.test-support.js";',
  "vitest.config.ts": 'import "./scripts/sequencer.js";',
  "scripts/sequencer.ts": "export {};",
  "vitest.integration.config.ts": 'setupFiles: ["./scripts/run.ts"]',
  ".prettierignore": "dist",
  "pnpm-lock.yaml": lock("19.0.0"),
  "docs/a.md": "",
};
const repoWith = (overrides = {}, base = {}) => {
  const files = { ...fixtureFiles, ...overrides };
  return {
    tracked: Object.keys(files).filter((file) => files[file] !== undefined),
    read: (file) => files[file],
    readBase: (file) => ({ ...fixtureFiles, ...base })[file],
  };
};
const on = (plan) =>
  Object.entries(plan.lanes)
    .filter(([, selected]) => selected)
    .map(([lane]) => lane);
const unitAll = Object.keys(fixtureFiles)
  .filter((f) => f.endsWith(".test.ts") && !f.includes(".integration."))
  .sort();
const guard = "tests/guard.test.ts";

test("selection table: lanes, test files and typecheck scope per change", () => {
  const cases = [
    {
      name: "docs only",
      files: ["docs/a.md", "README.md", ".agents/skills/a/SKILL.md"],
      lanes: ["lint"],
    },
    {
      name: "how lanes set up and run",
      files: [".github/actions/ci-setup/action.yml"],
      lanes,
      tests: unitAll,
      integration: ["apps/host/src/store.integration.test.ts", "tests/team.integration.test.ts"],
      typecheck: "all",
    },
    {
      name: "release workflow",
      files: [".github/workflows/release.yml"],
      lanes: ["lint", "native-windows"],
    },
    {
      name: "CI script",
      files: [".github/scripts/ci-sharding.mjs", ".github/workflows/provider-data.yml"],
      lanes: ["lint"],
    },
    {
      name: "leaf package",
      files: ["packages/leaf/src/leaf.ts"],
      lanes: ["lint", "build-types", "build", "tests"],
      // tests/tool.test.ts imports the leaf relatively.
      tests: ["packages/leaf/src/leaf.test.ts", "tests/tool.test.ts", guard],
      typecheck: ["leaf"],
    },
    {
      name: "shared core package",
      files: ["packages/core/src/index.ts"],
      lanes: [
        "lint",
        "build-types",
        "build",
        "tests",
        "integration",
        "native-windows",
        "browser-journeys",
      ],
      // The web app depends on it too, but no import of its test leads there.
      tests: [
        "apps/host/src/main.test.ts",
        "packages/core/src/index.test.ts",
        "packages/protocol/src/index.test.ts",
        "tests/host-flow.test.ts",
        "tests/prettier.test.ts",
        guard,
      ],
      integration: ["apps/host/src/store.integration.test.ts", "tests/team.integration.test.ts"],
      typecheck: ["core", "host", "protocol", "web"],
    },
    {
      name: "a test-only edit runs itself, not its package's dependents",
      files: ["packages/core/src/index.test.ts"],
      lanes: ["lint", "build-types", "tests", "native-windows"],
      tests: ["packages/core/src/index.test.ts", guard],
      typecheck: ["core"],
    },
    {
      name: "the compiler settings of the tests",
      files: ["tsconfig.tests.json"],
      lanes: ["lint", "build-types"],
    },
    {
      name: "root config",
      files: ["tsconfig.base.json"],
      lanes: [
        "lint",
        "build-types",
        "build",
        "tests",
        "integration",
        "native-windows",
        "android",
        "browser-journeys",
      ],
      tests: unitAll,
      integration: ["apps/host/src/store.integration.test.ts", "tests/team.integration.test.ts"],
      typecheck: "all",
    },
    {
      name: "unit runner",
      files: ["scripts/sequencer.ts"],
      lanes: ["lint", "build-types", "tests"],
      tests: unitAll,
      typecheck: [],
    },
    {
      name: "integration runner",
      files: ["scripts/run.ts"],
      lanes: ["lint", "build-types", "integration"],
      integration: ["apps/host/src/store.integration.test.ts", "tests/team.integration.test.ts"],
      typecheck: [],
    },
    {
      name: "a loose script runs what imports it",
      files: ["scripts/helper.ts"],
      lanes: ["lint", "build-types", "build", "tests", "integration"],
      tests: ["apps/host/src/main.test.ts", "tests/host-flow.test.ts", guard],
      integration: ["apps/host/src/store.integration.test.ts", "tests/team.integration.test.ts"],
      typecheck: ["host"],
    },
    {
      name: "test support selects its importers",
      files: ["tests/team.test-support.ts"],
      lanes: ["lint", "build-types", "integration"],
      integration: ["tests/team.integration.test.ts"],
      typecheck: [],
    },
    {
      name: "a lint input runs the tests that name it",
      files: [".prettierignore"],
      lanes: ["lint", "build-types", "tests"],
      tests: ["tests/prettier.test.ts", guard],
      typecheck: [],
    },
    {
      name: "unknown path fails open",
      files: ["mystery.txt"],
      lanes: [
        "lint",
        "build-types",
        "build",
        "tests",
        "integration",
        "android",
        "browser-journeys",
        "electron-contract",
      ],
      tests: unitAll,
      integration: ["apps/host/src/store.integration.test.ts", "tests/team.integration.test.ts"],
      typecheck: "all",
    },
  ];
  for (const c of cases) {
    const plan = decide(c.files, fixtureGraph, fixtureGraph, { repo: repoWith() });
    assert.deepEqual(on(plan), c.lanes, c.name);
    assert.deepEqual(plan.files.tests, (c.tests ?? []).toSorted(), c.name);
    assert.deepEqual(plan.files.integration, (c.integration ?? []).toSorted(), c.name);
    if (c.typecheck) assert.deepEqual(plan.typecheck, c.typecheck, c.name);
    assert.equal(plan.shards.tests > 0, plan.files.tests.length > 0, c.name);
    // A pull request builds what it changes, as main will.
    const main = decide(c.files, fixtureGraph, fixtureGraph, { event: "push", repo: repoWith() });
    assert.deepEqual(plan.build, main.build, c.name);
    assert.equal(plan.lanes["native-windows"], main.lanes["native-windows"], c.name);
  }
});
test("a root test reaching a package by relative import runs when that package is affected", () => {
  // host-flow imports host's source by path, never by name; a host manifest change still reaches it.
  const host = decide(["apps/host/package.json"], fixtureGraph, fixtureGraph, {
    repo: repoWith({}),
  });
  assert.ok(host.files.tests.includes("tests/host-flow.test.ts"));
});
test("a lockfile change selects the importers whose entries changed", () => {
  const web = decide(["pnpm-lock.yaml"], fixtureGraph, fixtureGraph, {
    repo: repoWith({ "pnpm-lock.yaml": lock("19.1.0") }),
  });
  assert.deepEqual(web.affected, ["web"]);
  assert.deepEqual(on(web), [
    "lint",
    "build-types",
    "build",
    "tests",
    "native-windows",
    "browser-journeys",
  ]);
  assert.deepEqual(web.files.tests, ["apps/web/src/app.test.ts", guard, "tests/prettier.test.ts"]);
  // A shared package entry changed: only the importers that install it.
  const shared = lock("19.0.0").replace("react@19.0.0: {}", "react@19.0.0: {resolution: x}");
  const other = decide(["pnpm-lock.yaml"], fixtureGraph, fixtureGraph, {
    repo: repoWith({ "pnpm-lock.yaml": shared }),
  });
  assert.deepEqual(other.affected, ["web"]);
  assert.deepEqual(lockfileChanges(lock("1"), lock("2")).importers, ["apps/web"]);
  // A transitive update reaches its consumers even when their own entries are unchanged.
  const graph = (protocol, page) =>
    [
      "importers:",
      "",
      "  apps/marketing:",
      "    dependencies:",
      "      next:",
      "        specifier: 1.0.0",
      `        version: ${page}`,
      "  packages/database:",
      "    dependencies:",
      "      pg:",
      "        specifier: 8.0.0",
      "        version: 8.0.0",
      "",
      "snapshots:",
      "",
      `  next@${page}: {}`,
      "",
      "  pg@8.0.0:",
      "    dependencies:",
      `      pg-protocol: ${protocol}`,
      "",
      `  pg-protocol@${protocol}: {}`,
      "",
    ].join("\n");
  assert.deepEqual(lockfileChanges(graph("1.0.0", "1.0.0"), graph("1.0.1", "1.0.1")), {
    importers: ["apps/marketing", "packages/database"],
    other: false,
  });
  // Settings, catalogs, overrides and patches reach everything, even beside importer edits.
  assert.equal(lockfileChanges(lock("1"), `settings:\n  x: 1\n${lock("1")}`).other, true);
  const mixed = decide(["pnpm-lock.yaml"], fixtureGraph, fixtureGraph, {
    repo: repoWith({ "pnpm-lock.yaml": `overrides:\n  react: 19.1.0\n${lock("19.1.0")}` }),
  });
  assert.equal(mixed.typecheck, "all");
  assert.deepEqual(mixed.files.tests, unitAll);
  // An unreadable base lockfile cannot narrow anything.
  const missing = decide(["pnpm-lock.yaml"], fixtureGraph, fixtureGraph, {
    repo: repoWith({}, { "pnpm-lock.yaml": undefined }),
  });
  assert.equal(missing.typecheck, "all");
});
test("a deleted package still selects its dependents through the base graph", () => {
  const head = fixtureGraph.filter((p) => p.name !== "leaf");
  const base = fixtureGraph.map((p) =>
    p.name === "host" ? { ...p, deps: ["protocol", "leaf"] } : p,
  );
  const plan = decide(["packages/leaf/src/leaf.ts"], head, base, {
    repo: repoWith({
      "packages/leaf/src/leaf.ts": undefined,
      "packages/leaf/src/leaf.test.ts": undefined,
    }),
  });
  assert.deepEqual(plan.affected, ["host", "leaf"]);
  assert.ok(plan.files.integration.includes("apps/host/src/store.integration.test.ts"));
});
test("main pushes build what they changed; full runs run and build everything", () => {
  const push = decide(["packages/leaf/src/leaf.ts"], fixtureGraph, fixtureGraph, {
    event: "push",
    repo: repoWith(),
  });
  assert.deepEqual(push.build, ["leaf"]);
  assert.deepEqual(push.files.tests, [
    "packages/leaf/src/leaf.test.ts",
    guard,
    "tests/tool.test.ts",
  ]);
  const full = decide([], fixtureGraph, fixtureGraph, { event: "full", repo: repoWith() });
  assert.ok(Object.values(full.lanes).every(Boolean));
  assert.deepEqual(full.whole, { tests: true, integration: true });
  assert.deepEqual(full.files.tests, unitAll);
  assert.equal(full.build, "all");
  assert.deepEqual(full.nativeMac, allNativeMacTasks);
});
test("Vitest path filters match by substring, so the plan names every file they reach", () => {
  const plan = decide(["tests/a.test.ts"], fixtureGraph, fixtureGraph, {
    repo: repoWith({ "tests/a.test.ts": "", "packages/leaf/tests/a.test.ts": "" }),
  });
  assert.ok(plan.files.tests.includes("packages/leaf/tests/a.test.ts"));
});
test("detector errors select every lane and every native task", () => {
  const plan = detect({ root: "/missing", event: "pull_request" });
  assert.ok(plan.detectionError);
  assert.deepEqual(androidTaskOutputs(plan), { "agent-phone": true, "mobile-android": true });
  assert.ok(Object.values(plan.lanes).every(Boolean));
  assert.deepEqual(plan.nativeMac, allNativeMacTasks);
  assert.throws(() => parseDiff("a.ts"));
  assert.deepEqual(parseDiff("a b.ts\0old.ts\0"), ["a b.ts", "old.ts"]);
});

const realFiles = parseDiff(execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }));
const realGraph = readGraph(process.cwd());
const nativeInputs = JSON.parse(readFileSync(".github/scripts/ci-native-inputs.json", "utf8"));
const realRepo = {
  tracked: realFiles,
  read: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  },
  readBase: () => undefined,
};
const real = (files, event = "pull_request") =>
  decide(files, realGraph, realGraph, { event, repo: realRepo });
test("real graph includes every workspace dependency kind", () => {
  assert.equal(
    realGraph.find((entry) => entry.name === "@opensteer/plugin-engine-sdk")?.dir,
    "packages/plugin-engine/sdk",
  );
  assert.ok(
    real(["packages/plugin-engine/sdk/src/index.ts"]).typecheck.includes(
      "@opensteer/plugin-engine-sdk",
    ),
  );
  assert.ok(realGraph.length > 40);
  assert.ok(realGraph.find((p) => p.name === "@opensteer/host").deps.length);
});
test("app READMEs run the prose checks in lint without building the app", () => {
  for (const app of ["mobile", "desktop", "browser-extension", "web"]) {
    const file = `apps/${app}/README.md`;
    for (const event of ["pull_request", "push"])
      assert.deepEqual(on(real([file], event)), ["lint"]);
  }
});
test("the Linux unit universe leaves out other lanes' files", () => {
  const { tests, integration } = laneUniverse(realFiles);
  for (const file of [...realBrowserTests, ...darwinOnlyTests])
    assert.ok(!tests.includes(file), file);
  assert.ok(
    !tests.some((file) => /\.(integration|windows|gui|engine|device|soak)\.test\./.test(file)),
  );
  assert.ok(integration.every((file) => file.includes(".integration.test.")));
});
test("changes to script entry points select the help guard in the unit lane", () => {
  for (const file of [
    "scripts/new-tool.ts",
    ".github/scripts/new-tool.mjs",
    "deploy/home/install.sh",
  ])
    assert.ok(real([file]).files.tests.includes("tests/scripts-help.test.ts"), file);
});
test("real native selection: PRs for their own sources, main for everything they import", () => {
  const cases = [
    // [file, PR tasks, main push tasks]
    [".github/workflows/release.yml", [], []],
    [".github/workflows/ci.yml", allNativeMacTasks, allNativeMacTasks],
    ["apps/web/src/app-model.ts", [], []],
    [
      "apps/desktop/native/passwords/Sources/Broker.swift",
      ["passwords-helper", "passwords-tests", "release-native"],
      ["passwords-helper", "passwords-tests", "release-native"],
    ],
    // The helper build scripts import this release cache module.
    [
      "apps/desktop/scripts/native-build-cache.ts",
      ["computer-helper", "passwords-helper", "dictation-helper", "release-native"],
      ["computer-helper", "passwords-helper", "dictation-helper", "release-native"],
    ],
    ["plugins/apple-calendar/app.json", ["mac-plugins"], ["mac-plugins"]],
    ["tests/kernel-lock.test.ts", ["iphone"], ["iphone"]],
    [
      "packages/protocol/src/browser.ts",
      [],
      [
        "computer-helper",
        "computer-tests",
        "dictation-helper",
        "iphone",
        "passwords-helper",
        "release-native",
      ],
    ],
  ];
  for (const [file, pr, push] of cases) {
    assert.deepEqual(real([file]).nativeMac, pr, `${file} on a PR`);
    assert.deepEqual(real([file], "push").nativeMac.toSorted(), push.toSorted(), `${file} on main`);
  }
});
test("real Windows selection is main's on PRs, and Android's follows its own sources", () => {
  const windows = (file, event) => real([file], event).lanes["native-windows"];
  for (const file of [
    "apps/desktop/process-supervisor/main.go",
    "apps/runner/native-fs-helper/go.mod",
    "packages/harness/src/new-case.windows.test.ts",
    ".github/scripts/run-as-standard-user.ps1",
    ".github/workflows/release.yml",
    "vitest.windows.config.ts",
    "packages/shared/src/processControl.ts",
    "pnpm-lock.yaml",
    // The Home's own code and its migrations: Windows runs them on another PostgreSQL.
    "apps/host/src/main.ts",
    "packages/database/src/migrations.ts",
  ]) {
    assert.equal(windows(file, "pull_request"), true, file);
    assert.equal(windows(file, "push"), true, file);
  }
  for (const event of ["pull_request", "push"])
    for (const file of ["docs/releases.md", "apps/web/src/app/app.tsx"])
      assert.equal(windows(file, event), false, file);
  const android = (file, event) => androidTaskOutputs(real([file], event))["agent-phone"];
  for (const file of [
    "apps/agent-phone/app/src/main/Phone.kt",
    "apps/mobile/modules/phone-browser/android/src/main/java/A.kt",
    "packages/core/src/fixtures/notification-preview-v1.json",
    "packages/runner-auth/src/agent-phone-wire.ts",
  ])
    assert.equal(android(file, "pull_request"), true, file);
  assert.equal(android("packages/core/src/index.ts", "pull_request"), false);
  assert.equal(android("packages/core/src/index.ts", "push"), true);
  // Shared fixtures keep their package's unit tests too.
  assert.ok(real(["packages/core/src/fixtures/notification-preview-v1.json"]).lanes.tests);
});
test("Check requires the Android job for either task, and the plan distinguishes their inputs", () => {
  for (const [file, agent, mobile] of [
    ["apps/agent-phone/app/src/main/Phone.kt", true, false],
    ["apps/mobile/src/app.tsx", false, true],
    ["packages/client/src/index.ts", false, true],
    ["scripts/mobile-android-release.ts", false, true],
    ["tests/mobile-android-release.test.ts", false, true],
    ["scripts/mobile-ios-ota.ts", false, true],
    [".github/workflows/mobile-android-release.yml", false, true],
    ["apps/mobile/modules/phone-display/android/build.gradle", true, true],
    ["apps/mobile/modules/composer-editor/android/build.gradle", true, true],
    ["packages/media/fixtures/wire-vectors.json", true, true],
    ["docs/help.md", false, false],
  ]) {
    const plan = decide([file], realGraph);
    assert.deepEqual(
      androidTaskOutputs(plan),
      { "agent-phone": agent, "mobile-android": mobile },
      file,
    );
    assert.equal(plan.lanes.android, agent || mobile, file);
  }
  const plan = decide([], realGraph, realGraph, { event: "full" });
  assert.deepEqual(androidTaskOutputs(plan), { "agent-phone": true, "mobile-android": true });
  for (const bad of [
    undefined,
    {},
    { "mobile-android": true },
    { "agent-phone": true, "mobile-android": "false" },
    { "agent-phone": false, "mobile-android": false },
  ]) {
    assert.throws(() => androidTaskOutputs({ ...plan, androidTasks: bad }), /Android task plan/);
  }
});
test("extension changes run the Host browser source journey without selecting the Host suite", () => {
  const journey = "apps/host/src/browser/browser-source-journey.integration.test.ts";
  for (const [file, event] of [
    ["apps/browser-extension/src/worker.ts", "pull_request"],
    ["apps/browser-extension/scripts/build.mjs", "push"],
  ]) {
    const plan = real([file], event);
    assert.equal(plan.lanes["browser-journeys"], true, file);
    assert.equal(plan.lanes.integration, true, file);
    assert.ok(plan.files.integration.includes(journey), file);
    assert.ok(!plan.affected.includes("@opensteer/host"), file);
  }
});
test("changes to an app run the integration tests that build or start it without importing it", () => {
  const text = (file) => readFileSync(file, "utf8");
  const integration = execFileSync("git", ["ls-files", "*.integration.test.ts"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  for (const [file, builds] of [
    ["apps/web/src/components/account-sign-in-dialog.tsx", "buildTestWeb("],
    ["apps/browser-runtime/src/main.ts", "apps/browser-runtime/dist"],
  ]) {
    const users = integration.filter((test) => text(test).includes(builds));
    assert.ok(users.length, builds);
    const plan = real([file]);
    for (const user of users) assert.ok(plan.files.integration.includes(user), `${file}: ${user}`);
  }
  // Nearly every process of the suite runs under it.
  assert.ok(real(["apps/desktop/process-supervisor/main.go"]).whole.integration);
  assert.ok(real(["apps/desktop/scripts/build-process-supervisor.ts"]).whole.integration);
  for (const name of ["main_test.go", "wait_windows.go", "wait_darwin.go", "engine-ipc.test.ts"]) {
    const plan = real([`apps/desktop/process-supervisor/${name}`]);
    assert.equal(plan.whole.integration, false, name);
    assert.equal(plan.lanes["native-windows"], true, name);
  }
});
test("real browser journeys run for their owners, their dependencies and their runner", () => {
  for (const file of [
    ...realBrowserTests,
    "vitest.browser.config.ts",
    "packages/client/src/index.ts",
  ])
    assert.equal(real([file]).lanes["browser-journeys"], true, file);
  // The control plane owns one: the portal's handoff origin in a real browser.
  assert.equal(real(["apps/control-plane/src/main.ts"]).lanes["browser-journeys"], true);
  // The control plane, the Host and the extension's own test harness are not in the web app: a pull
  // request leaves its journeys out, and main runs them all the same.
  for (const [file, web, extension] of [
    ["apps/control-plane/src/main.ts", false, false],
    ["apps/host/src/main.ts", false, false],
    ["packages/database/src/index.ts", false, false],
    ["apps/browser-extension/src/worker.ts", false, true],
    ["packages/client/src/index.ts", true, false],
    ["apps/web/src/main.tsx", true, false],
    ["apps/web/scripts/pinned-tabs-journey.ts", true, false],
    // Not a source: whatever it is, the app's package may use it. So may one that is gone.
    ["packages/client/assets/unknown.svg", true, false],
    ["packages/client/src/gone.ts", true, false],
    // The extension's test drives the real Chrome helper, which it builds itself.
    ["apps/desktop/chrome-native-host/main.go", false, true],
    ["vitest.browser.config.ts", true, true],
  ]) {
    // Beside a change to the Host, which alone reaches the real Chromium suites.
    const plan = real([file, "apps/host/src/main.ts"]);
    assert.deepEqual(plan.browser, { chromium: true, extension, web }, file);
    assert.equal(plan.shards["browser-journeys"], web ? 4 : 2, file);
  }
  // The helper alone selects the lane, though the package that owns it has no browser test.
  for (const event of ["pull_request", "push"])
    assert.equal(real(["apps/desktop/chrome-native-host/main.go"], event).browser.extension, true);
  // What every workspace compiles or installs with is part of each of them.
  const both = real(["tsconfig.base.json", "apps/host/src/main.ts"]);
  assert.deepEqual(both.browser, { chromium: true, extension: true, web: true });
  assert.equal(leftOut(both), undefined);
  assert.match(leftOut(real(["apps/host/src/main.ts"])), /web app's journeys, .*extension/);
  // Main takes the lane whole, as its packages own it.
  assert.deepEqual(real(["apps/host/src/main.ts"], "push").browser, both.browser);
  // The marketing site reaches no browser-journey owner.
  assert.equal(real(["apps/marketing/package.json"]).lanes["browser-journeys"], false);
  // Identity does: root journeys import Host source by path, and the Host depends on identity.
  assert.equal(real(["packages/identity/src/index.ts"]).lanes["browser-journeys"], true);
});
test("git fixture: a main push checks its one commit; anything else runs everything", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "ci-push-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const write = (p, s) => {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), s);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=F",
      "-c",
      "user.email=f@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "f",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
    write("packages/a/package.json", JSON.stringify({ name: "a" }));
    write("packages/a/src/a.test.ts", "");
    write("apps/desktop/package.json", JSON.stringify({ name: "desktop" }));
    const first = commit();
    write("apps/desktop/native/passwords/Sources/Broker.swift", "// changed");
    commit();
    const push = detect({ root, event: "push", before: first });
    assert.deepEqual(push.nativeMac, ["passwords-helper", "passwords-tests", "release-native"]);
    assert.equal(push.lanes.tests, false);
    write("docs/a.md", "x");
    commit();
    // A docs-only merge runs lint alone on main.
    const docs = detect({ root, event: "push", before: git("rev-parse", "HEAD^1") });
    assert.deepEqual(on(docs), ["lint"]);
    // Several commits in one push, or a new branch, run every lane and task.
    for (const before of [first, "0".repeat(40)]) {
      const all = detect({ root, event: "push", before });
      assert.deepEqual(all.nativeMac, allNativeMacTasks);
      assert.deepEqual(all.files.tests, ["packages/a/src/a.test.ts"]);
      // This fixture has no integration files, so only that lane stays off.
      assert.deepEqual(
        on(all).filter((lane) => lane !== "integration"),
        lanes.filter((lane) => lane !== "integration"),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("scheduled and manual runs take everything unless main has not changed", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    const plan = detect({ event });
    assert.deepEqual(plan.nativeMac, allNativeMacTasks);
    assert.ok(Object.values(plan.lanes).every(Boolean));
    assert.deepEqual(plan.whole, { tests: true, integration: true });
  }
  const unchanged = detect({ event: "schedule", unchangedSince: "a".repeat(40) });
  assert.deepEqual(androidTaskOutputs(unchanged), {
    "agent-phone": false,
    "mobile-android": false,
  });
  assert.deepEqual(unchanged.nativeMac, []);
  assert.deepEqual(on(unchanged), ["lint"]);
  assert.deepEqual(
    detect({ event: "workflow_dispatch", unchangedSince: "a".repeat(40) }).nativeMac,
    allNativeMacTasks,
  );
});

test("the last full run is the newest earlier scheduled or manual main run that passed", async () => {
  const run = (run_number, head_sha, conclusion = "success", head_branch = "main") => ({
    run_number,
    head_sha,
    head_branch,
    status: conclusion ? "completed" : "in_progress",
    conclusion,
  });
  const pages = {
    schedule: [
      run(12, "later"),
      run(9, "unfinished", null),
      run(8, "cancelled", "cancelled"),
      run(7, "failed", "failure"),
      run(4, "older"),
    ],
    workflow_dispatch: [run(6, "branch", "success", "feature"), run(5, "manual")],
  };
  const urls = [];
  const request = async (url) => {
    urls.push(url);
    const event = new URL(url).searchParams.get("event");
    return { ok: true, json: async () => ({ workflow_runs: pages[event] }) };
  };
  // Run 10 sees neither the later run nor a failed, cancelled or unfinished one.
  assert.equal(
    await lastFullRunSha({ repository: "o/r", runNumber: "10", token: "t", request }),
    "manual",
  );
  // A re-run of a failed run keeps its number, so a later skip cannot vouch for it.
  assert.equal(
    await lastFullRunSha({ repository: "o/r", runNumber: "7", token: "t", request }),
    "manual",
  );
  assert.ok(
    urls.every((url) => url.includes("/repos/o/r/actions/workflows/ci.yml/runs?branch=main")),
  );
  await assert.rejects(
    lastFullRunSha({
      repository: "o/r",
      runNumber: "10",
      token: "t",
      request: async () => ({ ok: false, status: 403 }),
    }),
    /HTTP 403/u,
  );
});
test("git fixture: dev/optional edges, deletion, rename, malformed manifest and missing base", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "ci-graph-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (p, s) => {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), s);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
  };
  try {
    git("init", "-q");
    write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    write("packages/a/package.json", JSON.stringify({ name: "a" }));
    write("packages/a/code.ts", "export {};");
    write(
      "packages/b/package.json",
      JSON.stringify({ name: "b", devDependencies: { a: "workspace:*" } }),
    );
    write(
      "packages/c/package.json",
      JSON.stringify({ name: "c", optionalDependencies: { b: "workspace:*" } }),
    );
    commit();
    const base = git("rev-parse", "HEAD").trim();
    assert.deepEqual(readGraph(root).find((p) => p.name === "c").deps, ["b"]);
    write("packages/a/code.ts", "export const changed=1;");
    commit();
    assert.deepEqual(detect({ root, event: "pull_request", base }).affected, ["a", "b", "c"]);
    renameSync(join(root, "packages/a/code.ts"), join(root, "packages/b/renamed.ts"));
    commit();
    assert.deepEqual(detect({ root, event: "pull_request", base }).affected, ["a", "b", "c"]);
    rmSync(join(root, "packages/a"), { recursive: true });
    // Removing workspace dependents too leaves the deleted owner resolvable only in base.
    rmSync(join(root, "packages/b"), { recursive: true });
    rmSync(join(root, "packages/c"), { recursive: true });
    write("packages/d/package.json", JSON.stringify({ name: "d" }));
    git("add", "packages/d/package.json");
    assert.deepEqual(
      readGraph(root).map((entry) => entry.name),
      ["d"],
    );
    commit();
    assert.ok(detect({ root, event: "pull_request", base }).affected.includes("a"));
    write("packages/d/package.json", "{");
    assert.ok(detect({ root, event: "pull_request", base }).detectionError);
    assert.ok(detect({ root, event: "pull_request", base: "missing-ref" }).full);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workflow steps name exactly the configured native-mac tasks and their Swift tests", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const config = JSON.parse(readFileSync(".github/scripts/ci-native-mac.json", "utf8"));
  const steps = parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs["native-mac"].steps;
  const named = new Set();
  const swiftTests = new Map(config.tasks.map(({ task }) => [task, new Set()]));
  const vitestRuns = new Map(config.tasks.map(({ task }) => [task, []]));
  for (const step of steps) {
    const tasks = [
      ...String(step.if ?? "").matchAll(/(?<!!)contains\(matrix\.tasks, '([^']+)'\)/gu),
    ].map((m) => m[1]);
    if (String(step.if ?? "") === "matrix.darwin")
      tasks.push(config.tasks.find((task) => task.lane).task);
    for (const task of tasks) {
      assert.ok(swiftTests.has(task), `step names unknown task ${task}`);
      named.add(task);
      for (const [, path] of String(step.run ?? "").matchAll(/swift test --package-path (\S+)/gu))
        swiftTests.get(task).add(path);
      // Explicit Vitest paths; the Darwin-only list comes from ci-test-files.mjs.
      for (const [, paths] of String(step.run ?? "").matchAll(
        /^\s*pnpm exec vitest run ([^$\n]+)$/gmu,
      ))
        vitestRuns.get(task).push(...paths.trim().split(/\s+/u));
    }
  }
  assert.deepEqual([...named].sort(), allNativeMacTasks.toSorted());
  for (const { task, tests = [], vitest = [] } of config.tasks) {
    assert.deepEqual([...swiftTests.get(task)].sort(), tests.toSorted(), task);
    assert.deepEqual(vitestRuns.get(task).toSorted(), vitest.toSorted(), task);
  }
});
test("the native input list names only tracked files and packages", () => {
  for (const [task, inputs] of Object.entries(nativeInputs))
    for (const input of inputs)
      assert.ok(
        realFiles.some((file) => file === input || file.startsWith(`${input}/`)),
        `${task}: ${input}`,
      );
});
test("dictation selects its Swift lane and pins its SDK independently", () => {
  const plan = decide(
    ["packages/apple-dictation/Sources/OpensteerDictation/DictationService.swift"],
    readGraph(process.cwd()),
  );
  assert.ok(plan.nativeMac.includes("dictation"));
  const [job] = nativeMacMatrix(["dictation"]);
  assert.equal(job.xcode, "/Applications/Xcode_26.3.app/Contents/Developer");
  assert.equal(job.swift, "packages/apple-dictation");
  assert.equal(nativeMacMatrix(["iphone"])[0].xcode, "/Applications/Xcode.app/Contents/Developer");
});
test("tasks of one machine share a job, which runs only the selected ones", async () => {
  const { readFileSync } = await import("node:fs");
  const { tasks } = JSON.parse(readFileSync(".github/scripts/ci-native-mac.json", "utf8"));
  const jobs = nativeMacMatrix(allNativeMacTasks);
  // Check compares the jobs' tasks with the plan's in this order.
  assert.deepEqual(
    jobs.flatMap((job) => job.tasks),
    allNativeMacTasks,
  );
  const { parse } = await import("yaml");
  const { steps } = parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs["native-mac"];
  const limit = (name) => tasks.find(({ task }) => task === name).timeout;
  for (const job of jobs)
    for (const name of job.tasks) {
      // Each task keeps the limit ci-timeouts.test.mjs holds it to, two minutes of set-up included.
      assert.equal(
        job.timeout,
        job.tasks.reduce((sum, each) => sum + limit(each) - 2, 2),
        name,
      );
      assert.equal(job.limits[name], limit(name) - 2);
      // A failed task leaves the others on its machine running.
      if (job.tasks.length > 1)
        for (const step of steps)
          if (step.if?.includes(`contains(matrix.tasks, '${name}')`)) {
            assert.match(step.if, /!cancelled\(\) && steps\.ready\.outcome == 'success' && /, name);
            assert.equal(step["timeout-minutes"], `\${{ matrix.limits['${name}'] }}`);
          }
      const task = tasks.find((entry) => entry.task === name);
      assert.equal(job.xcode, task.xcode ?? "/Applications/Xcode.app/Contents/Developer", name);
      assert.equal(job.runner, task.runner ?? "macos-15", name);
      for (const input of task.swift) assert.ok(job.swift.split(" ").includes(input), name);
    }
  // The two that write the plugins' tool lists anew come after the build that reads them.
  const writes = steps.findIndex((step) => step.name === "Build computer use helper");
  assert.ok(steps.findIndex((step) => step.name === "Build and test Mac plugins") < writes);
  assert.ok(writes < steps.findIndex((step) => step.name === "Test computer use"));
  // Check reads the Darwin-only files' inventory from the artifact named after this one task.
  assert.deepEqual(jobs.find((job) => job.darwin).tasks, [darwinTask]);
  const [partly, ...others] = nativeMacMatrix(["passwords-helper"]);
  assert.deepEqual(partly.tasks, ["passwords-helper"]);
  assert.equal(partly.timeout, limit("passwords-helper"));
  assert.deepEqual(others, []);
});

test("imports across workspaces lead to every file a manifest names, or to the whole package", () => {
  const files = {
    "packages/a/package.json": JSON.stringify({
      exports: {
        ".": { types: "./src/index.ts", default: "./src/other.js" },
        "./icons/*": "./icons/*",
        "./built": "./dist/built.js",
      },
    }),
    "packages/a/src/index.ts": "",
    "packages/a/src/other.ts": "",
    "packages/a/icons/one.png": "",
    "app/main.ts":
      'import "a";\nimport "a/icons/one.png?url";\nimport "./worker.js?worker";\nimport "react";',
    "app/worker.ts": 'import "a/built";\nimport "a/unknown";',
  };
  const known = new Set(Object.keys(files));
  const read = (file) => files[file];
  const { files: across, whole } = workspaceEdges(
    importEdges([...known], read),
    known,
    [{ name: "a", dir: "packages/a" }],
    read,
  );
  assert.deepEqual(across.get("app/main.ts"), [
    "app/worker.ts",
    "packages/a/src/index.ts",
    "packages/a/src/other.ts",
    "packages/a/icons/one.png",
  ]);
  assert.deepEqual([...whole], [["app/worker.ts", ["a", "a"]]]);
});
test("an import that names no source stands for its package and all that package depends on", () => {
  const main = "apps/web/src/main.tsx";
  const plan = (built, file) =>
    decide([file, "apps/host/src/main.ts"], realGraph, realGraph, {
      repo: {
        ...realRepo,
        read: (path) =>
          realRepo.read(path) +
          (built && path === main ? '\nimport "@opensteer/runner/built";' : ""),
      },
    }).browser.web;
  // The Runner's own source, a file of it that is none, and one of a package it depends on.
  for (const file of [
    "apps/runner/src/main.ts",
    "apps/runner/native-fs-helper/main.go",
    "packages/harness-codex/src/index.ts",
  ]) {
    assert.equal(plan(false, file), false, file);
    assert.equal(plan(true, file), true, file);
  }
});
test("a pull request runs the unit tests its change reaches; main runs those of every affected package", () => {
  const files = {
    // Read from beside the module, by name and by folder.
    "apps/host/src/guest.ts":
      'readFileSync(new URL("../guest/one.js", import.meta.url));\nreadFileSync(new URL(`../../web/pages/${name}`, import.meta.url));',
    "apps/host/src/guest.test.ts": 'import "./guest.js";',
    "apps/host/guest/one.js": "",
    "apps/web/pages/two.js": "",
    "apps/host/src/alone.ts": "",
    "apps/host/src/alone.test.ts": 'import "./alone.js";',
    "apps/host/src/place.test.ts": "readdirSync(import.meta.dirname);",
    "apps/host/src/icon.svg": "",
  };
  const plan = (changed, event = "pull_request") =>
    decide([changed], fixtureGraph, fixtureGraph, { event, repo: repoWith(files) });
  const host = (p) => p.files.tests.filter((file) => file.startsWith("apps/host/"));
  const all = ["alone", "guest", "main", "place"].map((name) => `apps/host/src/${name}.test.ts`);
  // The one that looks around where it stands runs for any change to its package.
  assert.deepEqual(host(plan("apps/host/src/alone.ts")), [all[0], all[3]]);
  assert.deepEqual(plan("apps/host/src/alone.ts").unreached, [all[1], all[2]]);
  for (const read of ["apps/host/guest/one.js", "apps/web/pages/two.js"])
    assert.ok(host(plan(read)).includes(all[1]), read);
  // No source, so any of the package may use it; and what the package depends on.
  for (const whole of ["apps/host/src/icon.svg", "apps/host/src/gone.ts"])
    assert.deepEqual(host(plan(whole)), all, whole);
  assert.deepEqual(host(plan("packages/core/src/index.ts")), [all[2], all[3]]);
  // Integration tests start whole builds: they stay with their package.
  assert.deepEqual(plan("apps/host/src/alone.ts").files.integration, [
    "apps/host/src/store.integration.test.ts",
    "tests/team.integration.test.ts",
  ]);
  // Where none is reached, the guards that scan the repository still run.
  const none = decide(["packages/leaf/src/new.ts"], fixtureGraph, fixtureGraph, {
    repo: repoWith({ "packages/leaf/src/new.ts": "" }),
  });
  assert.deepEqual(none.files.tests, [guard, "tests/tool.test.ts"]);
  assert.deepEqual(none.unreached, ["packages/leaf/src/leaf.test.ts"]);
  const main = plan("apps/host/src/alone.ts", "push");
  assert.deepEqual(host(main), all);
  assert.deepEqual(main.unreached, []);
  assert.match(leftOut(plan("apps/host/src/alone.ts")), /2 of \d+ unit test files/);
});
test("Check needs every lane, and the changes job and action publish the plan", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const action = parse(readFileSync(".github/actions/ci-changes/action.yml", "utf8"));
  for (const lane of lanes) {
    assert.ok(workflow.jobs.Check.needs.includes(lane), lane);
    assert.ok(workflow.jobs.changes.outputs[lane], lane);
    assert.ok(action.outputs[lane], lane);
  }
  for (const output of [
    "typecheck-filters",
    "build-filters",
    "tests-shards",
    "integration-shards",
    "browser-shards",
    ...browserParts.map((part) => `browser-${part}`),
  ]) {
    assert.ok(workflow.jobs.changes.outputs[output], output);
    assert.ok(action.outputs[output], output);
  }
  assert.equal(workflow.jobs["native-windows"]["runs-on"], "windows-2025");
  for (const task of ["agent-phone", "mobile-android"]) {
    assert.ok(workflow.jobs.changes.outputs[task]);
    assert.ok(
      workflow.jobs.android.steps.some(
        (step) => step.if === `needs.changes.outputs.${task} != 'false'`,
      ),
    );
  }
  const verify = workflow.jobs.android.steps.find((step) =>
    step.if?.includes("outputs.mobile-android"),
  );
  assert.equal(verify.env.EAS_BUILD_PROFILE, "beta");
  for (const command of [
    "expo prebuild --platform android",
    "exp+opensteer",
    "expo export --platform android",
    "*.hbc",
    ":app:compileReleaseKotlin",
    ":app:processReleaseMainManifest",
    "verifyReleaseManifest(",
  ])
    assert.ok(verify.run.includes(command), command);
});

void test("plugin built-artifact tests select on resource and build inputs outside their imports", () => {
  const builtArtifactTests = Object.keys(testExtraInputs).filter((file) =>
    file.includes(".integration."),
  );
  for (const input of [
    "scripts/plugin-engine/prepare-host.ts",
    "packages/plugin-engine/apps/src/index.ts",
    "apps/host/tsup.config.ts",
  ]) {
    const plan = real([input]);
    for (const file of builtArtifactTests)
      assert.ok(plan.files.integration.includes(file), `${input} must select ${file}`);
  }
  // The plugins' lock is a unit test of the plugins' folders, which it reads and never imports.
  assert.ok(real(["scripts/plugins-lock.ts"]).files.tests.includes("tests/plugins-lock.test.ts"));
  const universe = laneUniverse(realFiles);
  for (const file of Object.keys(testExtraInputs))
    assert.ok(
      (file.includes(".integration.") ? universe.integration : universe.tests).includes(file),
      file,
    );
});

test("electron-contract runs on capture/stream/media/Electron changes and full runs, skipping unrelated PRs", () => {
  for (const file of [
    // The update network smoke and what it imports: the feed's transport and the window policy.
    "apps/desktop/scripts/electron-update-network-smoke.ts",
    "apps/desktop/scripts/tsup.electron-update-network.config.ts",
    "apps/desktop/src/app/electron-update-network.ts",
    "apps/desktop/src/app/insider-release.ts",
    "apps/desktop/src/app/electron-window.ts",
    "apps/desktop/src/app/navigation-policy.ts",
    "apps/desktop/package.json",
    "apps/desktop/src/browser/capture/tab-capture-service.ts",
    "apps/desktop/src/browser/capture/encoder-worker.ts",
    "apps/desktop/src/browser/electron-browser-launcher.ts",
    "apps/desktop/src/supervisor/local-browser-runtime.ts",
    "apps/desktop/src/app/app-protocol.ts",
    "apps/desktop/scripts/electron-capture-lifecycle-smoke.ts",
    "apps/desktop/scripts/tsup.electron-capture-lifecycle.config.ts",
    "apps/desktop/scripts/test-support/smoke-guard.ts",
    // The keychain startup test and the startup it proves.
    "apps/desktop/scripts/test-electron-keychain-startup.ts",
    "apps/desktop/scripts/test-support/stand-in-keychain.cjs",
    "apps/desktop/scripts/electron-smoke-banner.ts",
    "apps/desktop/src/main.ts",
    "apps/desktop/src/secrets/protected-storage-wait.ts",
    "packages/client/src/auth/native-oauth.ts",
    "packages/browser-runtime-core/src/stream/tab-stream.ts",
    "packages/media/src/index.ts",
    "packages/shared/src/withTimeout.ts",
  ]) {
    assert.equal(real([file]).lanes["electron-contract"], true, `${file} on PR`);
    assert.equal(real([file], "push").lanes["electron-contract"], true, `${file} on main`);
  }
  for (const file of [
    "docs/releases.md",
    "apps/mobile/src/App.tsx",
    "apps/web/src/app-model.ts",
    "apps/control-plane/src/main.ts",
    "apps/host/src/main.ts",
    "packages/channel-slack/src/index.ts",
  ]) {
    assert.equal(real([file]).lanes["electron-contract"], false, `${file} should skip on PR`);
  }
  assert.equal(real([], "full").lanes["electron-contract"], true);
  // Relative import-closure and workspace package detection select helpers & workspace deps imported by the lifecycle smoke.
  const closureGraph = [
    ...fixtureGraph,
    { name: "desktop", dir: "apps/desktop", deps: [], coverage: [] },
  ];
  const closureRepo = repoWith({
    "apps/desktop/scripts/electron-capture-lifecycle-smoke.ts":
      'import { helper } from "./capture-helper.js";\nimport { x } from "core";',
    "apps/desktop/scripts/capture-helper.ts": "export const helper = 1;",
    "apps/desktop/scripts/unrelated.ts": "export const unrelated = 1;",
    "packages/core/src/index.ts": "export const x = 1;",
    "packages/leaf/src/index.ts": "export const y = 1;",
  });
  assert.equal(
    decide(["apps/desktop/scripts/capture-helper.ts"], closureGraph, closureGraph, {
      repo: closureRepo,
    }).lanes["electron-contract"],
    true,
  );
  assert.equal(
    decide(["packages/core/src/index.ts"], closureGraph, closureGraph, {
      repo: closureRepo,
    }).lanes["electron-contract"],
    true,
  );
  assert.equal(
    decide(["packages/leaf/src/index.ts"], closureGraph, closureGraph, {
      repo: closureRepo,
    }).lanes["electron-contract"],
    false,
  );
  assert.equal(
    decide(["apps/desktop/scripts/unrelated.ts"], closureGraph, closureGraph, {
      repo: closureRepo,
    }).lanes["electron-contract"],
    false,
  );
  // Lockfile changes touching apps/desktop trigger electron-contract; apps/web-only changes skip it.
  const lockBase = [
    "importers:",
    "  apps/desktop:",
    "    dependencies:",
    "      electron:",
    "        version: 45.5.0",
    "  apps/web:",
    "    dependencies:",
    "      react:",
    "        version: 19.0.0",
    "",
  ].join("\n");
  const lockDesktop = lockBase.replace("45.5.0", "45.5.1");
  const lockWeb = lockBase.replace("19.0.0", "19.1.0");
  assert.equal(
    decide(["pnpm-lock.yaml"], closureGraph, closureGraph, {
      repo: repoWith({ "pnpm-lock.yaml": lockDesktop }, { "pnpm-lock.yaml": lockBase }),
    }).lanes["electron-contract"],
    true,
  );
  assert.equal(
    decide(["pnpm-lock.yaml"], closureGraph, closureGraph, {
      repo: repoWith({ "pnpm-lock.yaml": lockWeb }, { "pnpm-lock.yaml": lockBase }),
    }).lanes["electron-contract"],
    false,
  );
});
