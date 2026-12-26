import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import {
  darwinOnlyTests,
  testExtraInputs,
  defaultTestInclude,
  defaultTestExclude,
  integrationTestInclude,
  optInIntegrationBenchmarks,
  realBrowserTests,
  windowsTestInclude,
} from "./ci-test-files.mjs";
import {
  importClosure,
  importEdges,
  importers,
  reverseEdges,
  workspaceEdges,
} from "./ci-imports.mjs";
import { applyReuse, findFullRun, findReuse } from "./ci-reuse.mjs";
import { browserParts, browserShards, unknownDuration } from "./ci-sharding.mjs";
import { matchesGlob, basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
export const lanes = [
  "lint",
  "build-types",
  "build",
  "tests",
  "integration",
  "native-mac",
  "native-windows",
  "android",
  "browser-journeys",
  "electron-contract",
];
const git = (root, args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
export function parseDiff(text) {
  if (!text) return [];
  if (!text.endsWith("\0")) throw new Error("Diff is not NUL terminated");
  return text.slice(0, -1).split("\0");
}
export function readGraph(root, ref) {
  const paths = parseDiff(
    git(root, ref ? ["ls-tree", "-rz", "--name-only", ref] : ["ls-files", "-z"]),
  );
  const workspace = ref
    ? git(root, ["show", `${ref}:pnpm-workspace.yaml`])
    : readFileSync(resolve(root, "pnpm-workspace.yaml"), "utf8");
  // Explicit workspace roots may contain several path segments.
  const groups = [...workspace.matchAll(/^\s*-\s+['"]?([\w/-]+)\/\*['"]?\s*$/gm)].map((m) => m[1]);
  if (!groups.length) throw new Error("Unsupported workspace definition");
  const manifests = paths.filter(
    (p) =>
      groups.some(
        (g) => p.startsWith(g + "/") && p.split("/").length === g.split("/").length + 2,
      ) &&
      p.endsWith("/package.json") &&
      (ref || existsSync(resolve(root, p))),
  );
  const graph = manifests.map((file) => {
    const m = JSON.parse(
      ref ? git(root, ["show", `${ref}:${file}`]) : readFileSync(resolve(root, file), "utf8"),
    );
    if (typeof m.name !== "string") throw new Error(`Missing name: ${file}`);
    const deps = Object.entries({
      ...m.dependencies,
      ...m.devDependencies,
      ...m.optionalDependencies,
      ...m.peerDependencies,
    })
      .filter(([, v]) => String(v).startsWith("workspace:"))
      .map(([k]) => k);
    const dir = file.slice(0, -13);
    const owned = paths.filter((p) => p.startsWith(dir + "/"));
    const matches = (file, globs) => globs.some((glob) => matchesGlob(file, glob));
    const coverage = [];
    if (owned.some((p) => realBrowserTests.includes(p))) coverage.push("browser-journeys");
    if (owned.some((p) => matches(p, integrationTestInclude))) coverage.push("integration");
    if (
      owned.some(
        (p) =>
          matches(p, defaultTestInclude) &&
          !matches(p, defaultTestExclude) &&
          !realBrowserTests.includes(p),
      )
    )
      coverage.push("tests");
    // Swift packages are built/tested on macOS; include their manifest dependency
    // closure below because the native lane also exercises their TS wire consumers.
    if (owned.some((p) => p.endsWith(".swift"))) coverage.push("native-mac");
    // The Android lane builds the standalone Gradle project (handled by path
    // below), phone setup workspaces and the generated agent-phone wire vectors.
    if (m.name.includes("agent-phone") || owned.some((p) => basename(p).startsWith("agent-phone-")))
      coverage.push("android");
    // Browser journeys are declared in package scripts and use Playwright.
    // Include every such owner rather than matching a directory-name substring.
    const scripts = Object.values(m.scripts ?? {});
    const browser = Object.hasOwn({ ...m.dependencies, ...m.devDependencies }, "playwright-core");
    if (
      browser &&
      (m.scripts?.["test:integration"] || scripts.some((v) => /-journey\.[cm]?[jt]s/.test(v)))
    )
      coverage.push("browser-journeys");
    return { name: m.name, dir, deps, coverage };
  });
  const names = new Set(graph.map((p) => p.name));
  if (
    !graph.length ||
    names.size !== graph.length ||
    graph.some((p) => p.deps.some((d) => !names.has(d)))
  )
    throw new Error("Incomplete workspace graph");
  return graph;
}
const docs = (p) =>
  !/fixture|test-support|(?:^|\/)SKILL\.md$/i.test(p) &&
  (p.startsWith("docs/") ||
    /^apps\/[^/]+\/README\.md$/.test(p) ||
    /^[^/]+\.md$/.test(p) ||
    /^(LICENSE|NOTICE|THIRD_PARTY_NOTICES)(\.[^/]*)?$/.test(p));
// Contributor guidance: agent instructions and skills for working on this repo.
// Nothing builds, ships or tests them, so they select no lane beyond lint.
const guidance = (p) => /^\.(agents|claude)\//.test(p);
// How every lane sets up and runs: only running the lanes proves an edit.
const laneDefinition = (p) => p === ".github/workflows/ci.yml" || p.startsWith(".github/actions/");
// Lint runs actionlint and the CI scripts' own tests; the scheduled full run backs them up.
const ciDefinition = (p) => p.startsWith(".github/") && !laneDefinition(p);
// Every workspace compiles or installs with these: typecheck everything, run every test.
const rootConfig = (p) =>
  /^(package\.json|tsconfig[^/]*\.json|\.npmrc|pnpm-workspace\.yaml|\.pnpmfile\.cjs)$/.test(p) ||
  p.startsWith("patches/");
// Outside any workspace: the files that import or name them decide their lanes.
const loose = (p) =>
  /^(scripts|tests|deploy|tooling|plugins)\//.test(p) ||
  /^(vitest(\.[\w-]+)?\.config\.ts|\.oxlintrc\.json|\.prettierrc\.json|\.prettierignore|\.gitignore|\.dockerignore|\.env\.example)$/.test(
    p,
  );
const code = (p) => /\.[cm]?[jt]sx?$/.test(p);
const isTest = (p) => /\.test\.[cm]?[jt]sx?$/.test(p);
// Started by hand in a virtual machine: the web app's drives the whole desktop app.
const isSmoke = (p) => /-smoke\.[cm]?[jt]s$/.test(p);
// A lane's runner: a change to these, or to what they import, reruns the lane's whole suite.
const harness = {
  tests: ["vitest.config.ts"],
  integration: ["vitest.integration.config.ts", "scripts/test-integration.ts", "deploy/compose"],
  "browser-journeys": ["vitest.browser.config.ts"],
};
// These build or start another workspace without importing its code: a change to it runs the
// integration tests that import them.
const builtWorkspaces = {
  "apps/host/src/runtime/web-distribution.test-support.ts": "@opensteer/web",
  "apps/host/src/agents/agent-screens.integration.test.ts": "@opensteer/browser-runtime",
  "apps/host/src/browser/browser-source-journey.integration.test.ts":
    "@opensteer/browser-extension",
};
// A test that finds files by where it stands may read any of its package: its imports do not tell.
const byPlace = /\bimport\.meta\.(?:dirname|filename|url)\b|\bprocess\.cwd\(\)|\bls-files\b/u;
// This standalone Gradle project intentionally has no Node workspace manifest; the
// Kotlin modules beside it and the shared fixtures its tests read select it too.
const androidSource = (p) =>
  p.startsWith("apps/agent-phone/") ||
  /^apps\/mobile\/modules\/(notification-preview|phone-connection|phone-browser|remote-text-input|composer-editor|phone-display)\/android\//.test(
    p,
  ) ||
  p === "packages/core/src/fixtures/notification-preview-v1.json" ||
  p === "packages/runner-auth/fixtures/device-proofs.v1.json" ||
  p === "packages/media/fixtures/wire-vectors.json" ||
  p.startsWith("packages/browser-core/test-vectors/") ||
  p === "apps/mobile/modules/phone-browser/index.ts" ||
  p === "apps/mobile/modules/phone-browser/types.ts";
// Real Electron contract smokes (capture lifecycle, update network, keychain startup): run on full
// runs and whenever Electron or what a smoke imports changes; unrelated PRs skip them completely.
const electronContractEntries = [
  "apps/desktop/scripts/electron-capture-lifecycle-smoke.ts",
  "apps/desktop/scripts/electron-update-network-smoke.ts",
];
const electronContractInputs = [
  "apps/desktop/package.json",
  "apps/desktop/src/browser/capture",
  "apps/desktop/src/browser/electron-browser-launcher.ts",
  "apps/desktop/src/supervisor/local-browser-runtime.ts",
  "apps/desktop/src/app/app-protocol.ts",
  ...electronContractEntries,
  // The keychain startup test runs the app itself, so it names what it is about, not all it imports.
  "apps/desktop/scripts/test-electron-keychain-startup.ts",
  "apps/desktop/scripts/test-support/stand-in-keychain.cjs",
  "apps/desktop/scripts/electron-smoke-banner.ts",
  "apps/desktop/src/main.ts",
  "apps/desktop/src/secrets",
  "apps/desktop/src/app/quit-question.ts",
  "packages/client/src/auth/native-oauth.ts",
  "apps/desktop/scripts/tsup.electron-capture-lifecycle.config.ts",
  "apps/desktop/scripts/tsup.electron-update-network.config.ts",
  "apps/desktop/scripts/test-support/smoke-guard.ts",
  "packages/browser-runtime-core/src/stream",
  "packages/media",
];
const nativeMac = JSON.parse(
  readFileSync(new URL("./ci-native-mac.json", import.meta.url), "utf8"),
);
const nativeInputs = JSON.parse(
  readFileSync(new URL("./ci-native-inputs.json", import.meta.url), "utf8"),
);
const shardLimits = JSON.parse(readFileSync(new URL("./ci-shards.json", import.meta.url), "utf8"));
const durations = JSON.parse(readFileSync(new URL("./ci-durations.json", import.meta.url), "utf8"));
const under = (file, prefix) => file === prefix || file.startsWith(`${prefix}/`);
/**
 * What can change a native-mac task's result: its Swift packages, the CI definition,
 * files its Swift tests read, and for a task that runs node (scripts or Vitest
 * files) what that code imports (ci-native-inputs.json) and the installed packages.
 * The iphone task's Vitest runs also prove it reads and launches nothing else
 * (ci-native-access.mjs). Main pushes select with these.
 */
export function nativeMacInputs(name) {
  const task = nativeMac.tasks.find((entry) => entry.task === name);
  if (!task) throw new Error(`Unknown native-mac task: ${name}`);
  return [
    ...nativeMac.ciInputs,
    ...task.swift,
    ...(task.extra ?? []),
    ...(task.scripts?.length || task.vitest?.length
      ? [...nativeMac.nodeInputs, ...(nativeInputs[task.task] ?? [])]
      : []),
  ];
}
/**
 * A PR selects a native-mac task only for its own sources, test files, and scripts with the
 * desktop build tooling they import; shared packages and installs wait for main.
 */
export function nativeMacOwnInputs(name) {
  const task = nativeMac.tasks.find((entry) => entry.task === name);
  if (!task) throw new Error(`Unknown native-mac task: ${name}`);
  return [
    ...task.swift,
    ...(task.extra ?? []),
    ...(task.scripts ?? []),
    ...(task.vitest ?? []),
    ...(task.lane ? darwinOnlyTests : []),
    ...(nativeInputs[task.task] ?? []).filter((input) => input.startsWith("apps/desktop/scripts/")),
  ];
}
/**
 * The tasks whose inputs `files` touch. Scheduled and manual runs, and detector errors,
 * select every task.
 */
export function nativeMacTasks(files, { full = false, narrow = false } = {}) {
  return nativeMac.tasks
    .filter(({ task }) => {
      if (full) return true;
      const inputs = narrow ? nativeMacOwnInputs(task) : nativeMacInputs(task);
      return files.some((file) => inputs.some((input) => under(file, input)));
    })
    .map(({ task }) => task);
}
/**
 * One job for each Mac the tasks need. Tasks that name the same `machine` run on one, after
 * another: the organization gets five Macs at once, and a job spends about 100 s before its task.
 */
export function nativeMacMatrix(tasks) {
  const setupMinutes = 2;
  const machines = new Map();
  for (const entry of nativeMac.tasks) {
    if (!tasks.includes(entry.task)) continue;
    const machine = entry.machine ?? entry.task;
    machines.set(machine, [...(machines.get(machine) ?? []), entry]);
  }
  return [...machines.values()].map((entries) => ({
    tasks: entries.map(({ task }) => task),
    // A task's limit counts the set-up of a machine of its own. Its step ends where that leaves
    // it, so one that hangs leaves the others their time.
    timeout: entries.reduce((total, { timeout }) => total + timeout - setupMinutes, setupMinutes),
    limits: Object.fromEntries(entries.map(({ task, timeout }) => [task, timeout - setupMinutes])),
    runner: entries[0].runner ?? "macos-15",
    swift: [...new Set(entries.flatMap(({ swift }) => swift))].join(" "),
    darwin: entries.some(({ lane }) => lane === true),
    xcode: entries[0].xcode ?? "/Applications/Xcode.app/Contents/Developer",
  }));
}
export const allNativeMacTasks = nativeMac.tasks.map(({ task }) => task);
const nativeWindows = JSON.parse(
  readFileSync(new URL("./ci-native-windows.json", import.meta.url), "utf8"),
);
/**
 * What can change the native-windows result: the CI definition, its Go modules,
 * the installed packages, what its build scripts and Windows-real Vitest files
 * import (ci-native-inputs.json), and any Windows-real test file, new ones included.
 * A pull request selects with them too: the lane takes five minutes and rarely waits for a
 * machine, and a Home that did not start on Windows once kept main red for ten runs.
 */
export function nativeWindowsInputs() {
  return [
    ...nativeWindows.ciInputs,
    ...nativeWindows.go,
    ...(nativeWindows.extra ?? []),
    ...nativeMac.nodeInputs,
    ...(nativeInputs["native-windows"] ?? []),
  ];
}
/** Scheduled and manual runs, and detector errors, always run it. */
export function nativeWindowsSelected(files, { full = false } = {}) {
  if (full) return true;
  const inputs = nativeWindowsInputs();
  return files.some(
    (file) =>
      inputs.some((input) => under(file, input)) ||
      windowsTestInclude.some((glob) => matchesGlob(file, glob)),
  );
}
/** The task that runs the Darwin-only files and uploads their inventory. */
export const darwinTask = nativeMac.tasks.find((task) => task.lane).task;
/** Every file the Linux unit and integration lanes discover, as their Vitest configs do. */
export function laneUniverse(tracked) {
  const matches = (file, globs) => globs.some((glob) => matchesGlob(file, glob));
  return {
    tests: tracked.filter(
      (file) =>
        matches(file, defaultTestInclude) &&
        !matches(file, defaultTestExclude) &&
        !realBrowserTests.includes(file) &&
        !darwinOnlyTests.includes(file) &&
        !file.split("/").includes("node_modules"),
    ),
    integration: tracked.filter(
      (file) =>
        matches(file, integrationTestInclude) &&
        !optInIntegrationBenchmarks.includes(file) &&
        !file.split("/").includes("node_modules"),
    ),
  };
}
/** Importer directories whose lockfile entries differ, and whether anything else differs. */
/**
 * Which workspace importers a lockfile edit reaches: their own entries changed, or a package
 * they depend on changed anywhere in their dependency closure. `other` is a change outside
 * importers, packages and snapshots (settings, catalogs, overrides, patches).
 */
export function lockfileChanges(base, head) {
  const unquote = (key) => key.replace(/^['"]|['"]$/g, "");
  const parse = (text) => {
    const keyed = { importers: new Map(), packages: new Map(), snapshots: new Map() };
    let rest = "";
    let section;
    let key;
    for (const line of text.split("\n")) {
      if (/^\S/.test(line)) {
        section = line.trim();
        key = undefined;
      }
      const map = keyed[section?.replace(/:$/, "")];
      const entry = map && /^ {2}(\S.*?):(?:\s|$)/.exec(line);
      if (entry) key = unquote(entry[1]);
      if (map && key !== undefined) map.set(key, (map.get(key) ?? "") + line + "\n");
      else if (!map) rest += line + "\n";
    }
    return { ...keyed, rest };
  };
  // Dependencies a block names, as snapshot keys: `name@version(peers)`.
  const dependencies = (block, importer) => {
    const found = [];
    let name;
    for (const line of block.split("\n")) {
      const child = /^ {6}(\S[^:]*):\s*(\S.*)?$/.exec(line);
      if (child) {
        name = unquote(child[1]);
        // Snapshots, and older importer entries, name the version inline.
        if (child[2] && !child[2].startsWith("link:")) found.push(`${name}@${unquote(child[2])}`);
        continue;
      }
      const version = importer && /^ {8}version:\s*(\S.*)$/.exec(line);
      if (version && name && !version[1].startsWith("link:"))
        found.push(`${name}@${unquote(version[1])}`);
    }
    return found;
  };
  const before = parse(base);
  const after = parse(head);
  const differs = (section) =>
    new Set(
      [...before[section].keys(), ...after[section].keys()].filter(
        (k) => before[section].get(k) !== after[section].get(k),
      ),
    );
  const changedPackages = differs("packages");
  const changed = new Set([...differs("snapshots"), ...changedPackages]);
  for (const snapshot of new Set([...before.snapshots.keys(), ...after.snapshots.keys()]))
    if (changedPackages.has(snapshot.replace(/\(.*$/, ""))) changed.add(snapshot);
  const reaches = (graph, roots) => {
    const seen = new Set();
    const queue = [...roots];
    while (queue.length) {
      const next = queue.pop();
      if (seen.has(next)) continue;
      seen.add(next);
      if (changed.has(next)) return true;
      const block = graph.snapshots.get(next);
      if (block) queue.push(...dependencies(block, false));
    }
    return false;
  };
  const importers = new Set(differs("importers"));
  // Either side's closure: an update and a removal both change what the importer installs.
  for (const graph of [before, after])
    for (const [dir, block] of graph.importers)
      if (!importers.has(dir) && reaches(graph, dependencies(block, true))) importers.add(dir);
  return { importers: [...importers].sort(), other: before.rest !== after.rest };
}
// Vitest treats each path argument as a substring filter; name everything it will match.
function expandFilters(selected, universe) {
  const lower = new Map(universe.map((file) => [file, file.toLowerCase()]));
  const chosen = new Set(selected);
  for (let grew = true; grew;) {
    grew = false;
    const filters = [...chosen].map((file) => file.toLowerCase());
    for (const file of universe)
      if (!chosen.has(file) && filters.some((filter) => lower.get(file).includes(filter))) {
        chosen.add(file);
        grew = true;
      }
  }
  return universe.filter((file) => chosen.has(file));
}
/** Shards in proportion to the selected files' recorded duration, up to the full count. */
export function shardCount(lane, selected, universe) {
  if (!selected.length) return 0;
  const weight = (files) =>
    files.reduce((sum, file) => sum + (durations[lane][file] ?? unknownDuration[lane]), 0);
  const limit = shardLimits[lane];
  return Math.max(1, Math.min(limit, Math.ceil((limit * weight(selected)) / weight(universe))));
}
/** What reading a whole repository's imports found: one scan for each `repo`, whatever it decides. */
const scans = new WeakMap();
const emptyRepo = { tracked: [], read: () => undefined, readBase: () => undefined };
/**
 * `event` is "pull_request", "push" (main, against the previous head) or "full"
 * (scheduled and manual runs). Pull requests and main pushes run only the unit and
 * integration files the change can reach; a PR runs Mac and Agent Phone work only for
 * their own sources, a main push for everything they import.
 */
export function decide(
  files,
  graph,
  baseGraph = graph,
  { event = "pull_request", repo = emptyRepo } = {},
) {
  const full = event === "full";
  const narrow = event === "pull_request";
  const reasons = [];
  const combined = new Map();
  for (const p of [...baseGraph, ...graph]) {
    const old = combined.get(p.name);
    combined.set(p.name, {
      ...p,
      deps: [...new Set([...(old?.deps ?? []), ...p.deps])],
      coverage: [...new Set([...(old?.coverage ?? []), ...(p.coverage ?? [])])],
    });
  }
  const packages = [...combined.values()];
  const owned = new Map();
  const ownerOf = (file) => {
    let owners = owned.get(file);
    if (!owners) owned.set(file, (owners = packages.filter((p) => file.startsWith(p.dir + "/"))));
    return owners;
  };
  const affected = new Set();
  // Packages whose own files changed, including test-only edits that select no dependents.
  const touched = new Set();
  const direct = new Set();
  // The help test discovers entry points on disk, so it has no import edge to them.
  const helpTest = "tests/scripts-help.test.ts";
  if (
    repo.tracked.includes(helpTest) &&
    files.some(
      (file) =>
        /^(?:scripts|\.github\/scripts)\//u.test(file) ||
        (file.startsWith("deploy/") &&
          /^(?:install(?:-.+)?|package-installer)\.sh$/u.test(basename(file))),
    )
  )
    direct.add(helpTest);
  const whole = { tests: full, integration: full, "browser-journeys": full };
  // Workspaces a lockfile edit reaches.
  const relocked = new Set();
  let everything = full;
  let typecheckAll = full;
  let typecheckTests = false;
  let agentPhone = false;
  let electronContractLockfile = false;
  const everyTest = () => {
    typecheckAll = whole.tests = whole.integration = whole["browser-journeys"] = true;
  };
  if (full) reasons.push("full run");
  const index = () => {
    const scanned = scans.get(repo);
    if (scanned) return scanned;
    const edges = importEdges(repo.tracked, repo.read);
    const reverse = reverseEdges(edges.files);
    const universe = laneUniverse(repo.tracked);
    const tests = new Set([...universe.tests, ...universe.integration, ...realBrowserTests]);
    const texts = new Map();
    const text = (file) => {
      if (!texts.has(file)) texts.set(file, repo.read(file) ?? "");
      return texts.get(file);
    };
    const runners = Object.fromEntries(
      Object.entries(harness).map(([lane, roots]) => [
        lane,
        { roots, files: importClosure(roots, edges.files) },
      ]),
    );
    const tracked = new Set(repo.tracked);
    const across = workspaceEdges(edges, tracked, graph, repo.read);
    const importedBy = reverseEdges(across.files);
    const scan = { edges, across, importedBy, reverse, universe, tests, text, runners, tracked };
    scans.set(repo, scan);
    return scan;
  };
  const mentions = (body, file) =>
    body.includes(file) &&
    new RegExp(`(?<![\\w./-])${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`).test(body);
  for (const file of files) {
    if (docs(file) || guidance(file)) continue;
    if (ciDefinition(file)) {
      reasons.push(`CI definition: ${file}`);
      continue;
    }
    if (file === "pnpm-lock.yaml") {
      const base = repo.readBase(file);
      const head = repo.read(file);
      const lock =
        base === undefined || head === undefined ? undefined : lockfileChanges(base, head);
      const dirs = lock?.importers ?? [];
      for (const dir of dirs) {
        const owner = packages.find((p) => p.dir === dir);
        if (owner) {
          affected.add(owner.name);
          touched.add(owner.name);
          relocked.add(owner.name);
        }
      }
      if (!lock || dirs.includes(".") || dirs.some((d) => !packages.some((p) => p.dir === d))) {
        everyTest();
        electronContractLockfile = true;
        reasons.push("lockfile: root or unreadable importer changed");
      } else if (lock.other) {
        // Settings, catalogs, overrides and patches can reach any importer, with or without
        // importer edits alongside.
        everyTest();
        electronContractLockfile = true;
        reasons.push("lockfile: settings, catalogs, overrides or patches changed");
      } else if (dirs.includes("apps/desktop")) {
        electronContractLockfile = true;
      }
      continue;
    }
    // `pnpm typecheck:tests` alone reads it, and builds nothing with it.
    if (file === "tsconfig.tests.json") {
      typecheckTests = true;
      reasons.push(`types of the tests: ${file}`);
      continue;
    }
    if (rootConfig(file)) {
      everyTest();
      reasons.push(`root config: ${file}`);
      continue;
    }
    if (androidSource(file)) {
      agentPhone = true;
      if (file.startsWith("apps/agent-phone/") || file.includes("/android/")) continue;
    }
    const owners = ownerOf(file);
    if (!owners.length && !loose(file)) {
      everything = true;
      reasons.push(`${laneDefinition(file) ? "lane definition" : "unknown path"}: ${file}`);
      continue;
    }
    if (
      owners.some((p) => p.name.includes("agent-phone")) ||
      basename(file).startsWith("agent-phone-")
    )
      agentPhone = true;
    const { reverse, tests, text, runners } = index();
    for (const p of owners) {
      touched.add(p.name);
      // A changed test file runs itself and its importers, not its package's dependents.
      if (!isTest(file)) affected.add(p.name);
    }
    if (!owners.length && code(file)) typecheckTests = true;
    if (tests.has(file)) direct.add(file);
    for (const importer of importers(file, reverse)) {
      if (tests.has(importer)) direct.add(importer);
      for (const p of ownerOf(importer)) affected.add(p.name);
    }
    for (const test of tests)
      if (
        mentions(text(test), file) ||
        (testExtraInputs[test] ?? []).some((input) => under(file, input))
      )
        direct.add(test);
    // The integration launcher builds the Linux supervisor. Go leaves out tests and other OSes.
    if (
      file === "apps/desktop/scripts/build-process-supervisor.ts" ||
      (under(file, "apps/desktop/process-supervisor") &&
        !/(_test|_windows|_darwin)\.go$|\.test\.ts$/.test(file))
    ) {
      whole.integration = true;
      reasons.push(`integration runner: ${file}`);
    }
    for (const [lane, runner] of Object.entries(runners)) {
      if (runner.roots.some((root) => under(file, root)) || runner.files.has(file)) {
        whole[lane] = true;
        reasons.push(`${lane} runner: ${file}`);
      }
    }
  }
  if (everything) {
    for (const p of packages) affected.add(p.name);
    everyTest();
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const p of packages)
      if (!affected.has(p.name) && p.deps.some((d) => affected.has(d))) {
        affected.add(p.name);
        grew = true;
      }
  }
  // A pull request selects by what its change reaches file by file, where nothing it touches can
  // reach every workspace. Main selects by package, and runs what this left out.
  const byFile = narrow && !typecheckAll && repo.tracked.length > 0;
  let reachedFiles;
  /**
   * Every source the change reaches by import, across workspaces too. A changed file that is no
   * source (an asset, a manifest), or is gone, stands for its whole workspace. So does an import
   * that names no source, and for all that workspace depends on.
   */
  const reached = () => {
    if (reachedFiles) return reachedFiles;
    const { across, importedBy, tracked } = index();
    const changed = new Set();
    const entire = new Set(relocked);
    for (const file of files) {
      changed.add(file);
      if (!code(file) || !tracked.has(file))
        for (const owner of ownerOf(file)) entire.add(owner.name);
    }
    for (const file of across.files.keys())
      if (
        ownerOf(file).some((owner) => entire.has(owner.name)) ||
        across.whole.get(file)?.some((name) => affected.has(name))
      )
        changed.add(file);
    return (reachedFiles = importClosure(changed, importedBy));
  };
  const reaches = (lane) => packages.some((p) => p.coverage.includes(lane) && affected.has(p.name));
  const selection = { tests: [], integration: [] };
  // Unit tests of an affected package that a pull request leaves out, for main to run.
  let unreached = [];
  let rootBrowser = false;
  if (repo.tracked.length && (affected.size || direct.size || whole.tests || whole.integration)) {
    const { edges, reverse, universe } = index();
    const names = new Set(packages.map((p) => p.name));
    const startsChanged = new Set();
    for (const [file, name] of Object.entries(builtWorkspaces))
      if (affected.has(name))
        for (const user of [file, ...importers(file, reverse)]) startsChanged.add(user);
    // Root tests import across workspaces without a manifest. A changed file in their import
    // closure already selected them; otherwise they run when a workspace package that closure
    // imports by name is affected. One that reaches no workspace at all is a repository guard.
    const reach = (file) => {
      const reached = { owned: false, names: new Set() };
      for (const found of importClosure([file], edges.files)) {
        // A relative import into a package depends on that package as much as its name does.
        for (const owner of ownerOf(found)) {
          reached.owned = true;
          reached.names.add(owner.name);
        }
        for (const name of edges.packages.get(found) ?? [])
          if (names.has(name)) reached.names.add(name);
      }
      return reached;
    };
    const rootSelected = (file) => [...reach(file).names].some((name) => affected.has(name));
    const isGuard = (file) => {
      const reached = reach(file);
      return !reached.owned && !reached.names.size;
    };
    const guards = [];
    const { text } = index();
    for (const lane of ["tests", "integration"]) {
      for (const file of universe[lane]) {
        const owners = ownerOf(file);
        const startsIt = lane === "integration" && startsChanged.has(file);
        if (whole[lane] || direct.has(file) || startsIt) selection[lane].push(file);
        else if (owners.length) {
          if (!owners.some((p) => affected.has(p.name))) continue;
          // Integration tests start whole builds, which no import of theirs names.
          const left =
            lane === "tests" && byFile && !reached().has(file) && !byPlace.test(text(file));
          (left ? unreached : selection[lane]).push(file);
        } else if (lane === "tests" && isGuard(file)) guards.push(file);
        else if (rootSelected(file)) selection[lane].push(file);
      }
    }
    // Root guards that import no workspace scan the repository's files; they run whenever
    // a package's unit tests could be affected, reached or not.
    if (selection.tests.length || unreached.length) selection.tests.push(...guards);
    for (const lane of ["tests", "integration"])
      selection[lane] = expandFilters(selection[lane], universe[lane]).sort();
    const taken = new Set(selection.tests);
    unreached = unreached.filter((file) => !taken.has(file)).sort();
    rootBrowser = realBrowserTests.some(
      (file) => direct.has(file) || (!ownerOf(file).length && rootSelected(file)),
    );
  }
  const universe = repo.tracked.length ? index().universe : { tests: [], integration: [] };
  const trackedContractEntries = everything
    ? []
    : electronContractEntries.filter((entry) => repo.tracked.includes(entry));
  const electronContractClosure = trackedContractEntries.length
    ? importClosure(trackedContractEntries, index().edges.files)
    : undefined;
  const electronContractPackages = new Set();
  if (electronContractClosure) {
    const names = new Set(packages.map((p) => p.name));
    const { edges } = index();
    for (const found of electronContractClosure) {
      for (const name of edges.packages.get(found) ?? []) {
        if (names.has(name) && name !== "@opensteer/desktop") {
          electronContractPackages.add(name);
        }
      }
    }
  }
  const electronContract =
    everything ||
    electronContractLockfile ||
    [...electronContractPackages].some((name) => affected.has(name)) ||
    files.some(
      (file) =>
        electronContractInputs.some((input) => under(file, input)) ||
        electronContractClosure?.has(file) === true,
    );
  /** Whether the change reaches an app: a source of it that ships or runs here. Yes for one not found. */
  const reachesApp = (name) =>
    !byFile ||
    !packages.some((p) => p.name === name) ||
    repo.tracked.some(
      (file) =>
        reached().has(file) &&
        !isTest(file) &&
        !isSmoke(file) &&
        ownerOf(file).some((owner) => owner.name === name),
    );
  const suites = whole["browser-journeys"] || reaches("browser-journeys") || rootBrowser;
  const appTest = (name) => suites && (whole["browser-journeys"] || reachesApp(name));
  const browser = {
    chromium: suites,
    extension: appTest("@opensteer/browser-extension"),
    web: appTest("@opensteer/web"),
  };
  // An edit to how lanes run is proven by running them, these too.
  const lanesEdited = files.some(
    (file) => laneDefinition(file) && !file.startsWith(".github/actions/ci-browser/"),
  );
  const macTasks = nativeMacTasks(files, { full: full || lanesEdited, narrow });
  const unit = selection.tests.length > 0;
  const integration = selection.integration.length > 0;
  const build = full || typecheckAll ? "all" : [...affected].sort();
  const typecheck = typecheckAll
    ? "all"
    : [...new Set([...affected, ...touched])].sort().filter((name) => combined.has(name));
  const androidTasks = {
    "agent-phone": full || lanesEdited || agentPhone || (!narrow && reaches("android")),
    // Android module sources can short-circuit the workspace walk above. Include
    // them explicitly, plus Metro dependencies and the config's generated inputs.
    "mobile-android":
      typecheckAll ||
      affected.has("@opensteer/mobile") ||
      files.some(
        (file) =>
          (file.startsWith("apps/mobile/") && !docs(file)) ||
          file.startsWith("scripts/mobile-android-") ||
          file.startsWith("tests/mobile-android-") ||
          file === "scripts/mobile-ios-release.ts" ||
          file === "scripts/mobile-ios-ota.ts" ||
          file === "scripts/release-version.cjs" ||
          file === "scripts/generate-apple-data-tools.ts" ||
          file === ".github/workflows/mobile-android-release.yml" ||
          file.startsWith("packages/integration-catalog/") ||
          file.startsWith("packages/integration-core/"),
      ),
  };
  return {
    version: 2,
    full: everything,
    reasons,
    affected: [...affected].sort(),
    nativeMac: macTasks,
    androidTasks,
    files: selection,
    unreached,
    whole: { tests: whole.tests && unit, integration: whole.integration && integration },
    shards: {
      tests: shardCount("tests", selection.tests, universe.tests),
      integration: shardCount("integration", selection.integration, universe.integration),
      "browser-journeys": browserShards(browser),
    },
    browser,
    typecheck,
    build,
    lanes: {
      lint: true,
      "build-types": typecheckAll || typecheckTests || typecheck.length > 0 || unit || integration,
      build: build.length > 0,
      tests: unit,
      integration,
      "native-mac": macTasks.length > 0,
      "native-windows": nativeWindowsSelected(files, { full }),
      android: Object.values(androidTasks).some(Boolean),
      "browser-journeys": browserShards(browser) > 0,
      "electron-contract": electronContract,
    },
  };
}
// Check validates one result per job. Whichever task selected this shared job,
// a skipped job must fail Check. Validate both step flags before exporting them.
export function androidTaskOutputs(plan) {
  const tasks = plan.androidTasks;
  if (
    typeof tasks?.["agent-phone"] !== "boolean" ||
    typeof tasks["mobile-android"] !== "boolean" ||
    Object.keys(tasks).length !== 2 ||
    plan.lanes?.android !== (tasks["agent-phone"] || tasks["mobile-android"])
  )
    throw new Error("Missing/invalid Android task plan");
  return tasks;
}
const idle = () => ({
  files: { tests: [], integration: [] },
  unreached: [],
  whole: { tests: false, integration: false },
  shards: { tests: 0, integration: 0, "browser-journeys": 0 },
  browser: { chromium: false, extension: false, web: false },
  typecheck: [],
  build: [],
});
/** Nothing but lint: a full run already passed on this tree, as `record` says. */
function lintOnly(reason, record) {
  return {
    version: 2,
    full: false,
    ...record,
    androidTasks: { "agent-phone": false, "mobile-android": false },
    reasons: [reason],
    affected: [],
    nativeMac: [],
    ...idle(),
    // Time-based quarantine expiry and published Stable compatibility still gate an idle main.
    lanes: Object.fromEntries(lanes.map((lane) => [lane, lane === "lint"])),
  };
}
/** A scheduled run with nothing new on main since the last full run. */
export const unchangedPlan = (sha) =>
  lintOnly(`main has not changed since the full run of ${sha}`, { unchangedSince: sha });
/** A main push that landed exactly the tree a full run tested. */
export const fullRunPlan = (fullRun) =>
  lintOnly(`the full run ${fullRun.run} of ${fullRun.head} passed on this tree`, { fullRun });
const singleCommit = (root, before) => before === git(root, ["rev-parse", "HEAD^1"]).trim();
export function detect({
  root = process.cwd(),
  event = process.env.EVENT_NAME,
  base = "HEAD^1",
  before = process.env.BEFORE_SHA,
  unchangedSince,
} = {}) {
  try {
    const graph = readGraph(root);
    const repo = {
      tracked: parseDiff(git(root, ["ls-files", "-z"])),
      read: (file) => {
        try {
          return readFileSync(resolve(root, file), "utf8");
        } catch {
          return undefined;
        }
      },
      readBase: (file) => {
        try {
          return git(root, ["show", `${base}:${file}`]);
        } catch {
          return undefined;
        }
      },
    };
    const changed = () =>
      parseDiff(git(root, ["diff", "--name-only", "-z", "--no-renames", base, "HEAD"]));
    if (event === "pull_request")
      return decide(changed(), graph, readGraph(root, base), { event, repo });
    if (event === "push") {
      // A push of one commit, as a merge is, checks what that commit changed; anything
      // else (several commits, a new branch, a force push) runs everything.
      if (!singleCommit(root, before)) return decide([], graph, graph, { event: "full", repo });
      return decide(changed(), graph, readGraph(root, base), { event, repo });
    }
    if (event === "schedule" && unchangedSince) return unchangedPlan(unchangedSince);
    return decide([], graph, graph, { event: "full", repo });
  } catch (error) {
    const wholeBrowser = { chromium: true, extension: true, web: true };
    return {
      version: 2,
      full: true,
      detectionError: true,
      androidTasks: { "agent-phone": true, "mobile-android": true },
      affected: [],
      reasons: [`detector fail-open: ${error.message}`],
      nativeMac: allNativeMacTasks,
      ...idle(),
      whole: { tests: true, integration: true },
      shards: { ...shardLimits, "browser-journeys": browserShards(wholeBrowser) },
      browser: wholeBrowser,
      typecheck: "all",
      build: "all",
      lanes: Object.fromEntries(lanes.map((k) => [k, true])),
    };
  }
}
/**
 * What a main push still has to run, given its `plan`: nothing again that passed on its exact
 * tree. Any doubt runs. A push of anything but one commit runs everything, as `detect` says.
 */
export async function withoutRepeats(plan, { single, options, ran }) {
  if (plan.detectionError || !single) return plan;
  const ask = (find) =>
    find(options).catch((error) => {
      console.warn(`Running every selected lane: ${error.message}`);
      return undefined;
    });
  const fullRun = await ask(findFullRun);
  if (fullRun) return fullRunPlan(fullRun);
  if (plan.full) return plan;
  const reused = await ask(findReuse);
  // The pull request may have left out what its change cannot reach: main runs that itself.
  return reused ? applyReuse(plan, reused, ran()) : plan;
}
/** In one line, what a pull request leaves out although its packages own it, and why. */
export function leftOut({ browser, files, lanes, unreached }) {
  const inLane = lanes["browser-journeys"];
  const parts = [
    unreached.length > 0 &&
      `${unreached.length} of ${unreached.length + files.tests.length} unit test files (\`unreached\` in the plan artifact)`,
    inLane && !browser.web && "the web app's journeys",
    inLane && !browser.extension && "the browser extension's test",
  ].filter(Boolean);
  return parts.length
    ? `Left out here and run on main, as the change reaches none of them through an import: ${parts.join(", ")}.`
    : undefined;
}
/**
 * The commit of the newest earlier scheduled or manual main run that passed. A
 * failed, cancelled or unfinished run qualified nothing, so the next scheduled run
 * takes everything again; a later run cannot vouch for a re-run of an earlier one.
 */
export async function lastFullRunSha({
  repository = process.env.GITHUB_REPOSITORY,
  runNumber = process.env.GITHUB_RUN_NUMBER,
  token = process.env.GITHUB_TOKEN,
  request = fetch,
} = {}) {
  const runs = [];
  for (const event of ["schedule", "workflow_dispatch"]) {
    const response = await request(
      `https://api.github.com/repos/${repository}/actions/workflows/ci.yml/runs?branch=main&event=${event}&status=success&per_page=20`,
      { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` } },
    );
    if (!response.ok) throw new Error(`Listing ${event} runs failed: HTTP ${response.status}`);
    runs.push(...(await response.json()).workflow_runs);
  }
  return runs
    .filter(
      (run) =>
        run.head_branch === "main" &&
        run.status === "completed" &&
        run.conclusion === "success" &&
        run.run_number < Number(runNumber),
    )
    .sort((left, right) => right.run_number - left.run_number)[0]?.head_sha;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/ci-changes.mjs\nSelects CI lanes and test shards using the workflow environment and the Git diff.",
    );
    process.exit(0);
  }
  let unchangedSince;
  if (process.env.EVENT_NAME === "schedule") {
    // A failed lookup runs the full plan rather than skip it.
    const last = await lastFullRunSha().catch((error) => {
      console.warn(`Running the full plan: ${error.message}`);
      return undefined;
    });
    if (last && last === git(process.cwd(), ["rev-parse", "HEAD"]).trim()) unchangedSince = last;
  }
  let plan = detect({ unchangedSince });
  if (process.env.EVENT_NAME === "push" && !plan.detectionError)
    plan = await withoutRepeats(plan, {
      single: singleCommit(process.cwd(), process.env.BEFORE_SHA),
      options: {
        sha: process.env.GITHUB_SHA,
        repository: process.env.GITHUB_REPOSITORY,
        token: process.env.GITHUB_TOKEN,
      },
      ran: () => detect({ event: "pull_request" }),
    });
  writeFileSync(process.env.CI_PLAN_PATH ?? "ci-plan.json", JSON.stringify(plan, null, 2) + "\n");
  const filters = (scope, suffix = "") =>
    scope === "all" ? "all" : scope.map((name) => `--filter=${name}${suffix}`).join(" ");
  const outputs = {
    "tests-shards": JSON.stringify(Array.from({ length: plan.shards.tests }, (_, i) => i + 1)),
    "integration-shards": JSON.stringify(
      Array.from({ length: plan.shards.integration }, (_, i) => i + 1),
    ),
    "browser-shards": JSON.stringify(
      Array.from({ length: plan.shards["browser-journeys"] }, (_, i) => i + 1),
    ),
    ...Object.fromEntries(browserParts.map((part) => [`browser-${part}`, plan.browser[part]])),
    "native-mac-tasks": JSON.stringify(nativeMacMatrix(plan.nativeMac)),
    "typecheck-filters": filters(plan.typecheck),
    // An app's build may read its workspace dependencies' builds.
    "build-filters": filters(plan.build, "..."),
    ...plan.lanes,
  };
  for (const [key, value] of Object.entries(outputs)) {
    const line = `${key}=${value}\n`;
    process.stdout.write(line);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  }
  const left = process.env.EVENT_NAME === "pull_request" ? leftOut(plan) : undefined;
  if (left) {
    console.log(left);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${left}\n`);
  }
}
