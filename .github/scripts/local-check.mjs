import { importEdges, importers, reverseEdges } from "./ci-imports.mjs";
import { darwinOnlyTests, realBrowserTests, testExtraInputs } from "./ci-test-files.mjs";
import { decide } from "./ci-changes.mjs";

const under = (file, prefix) => file === prefix || file.startsWith(`${prefix}/`);
const slowSuffix = /\.(integration|gui|engine|device|soak|windows|vm)\.test\./;

/**
 * The changed-file slice of CI. A global or unknown input still makes CI run
 * everything (`full`), but locally it only widens typecheck to every workspace:
 * GitHub `Check` owns builds and full suites, so repeating them here only delays
 * a push. When `repo` is provided, unit and Node script tests follow the same
 * import graph as CI while keeping slow lanes (integration, real browser, GUI,
 * Windows) scoped to direct or same-stem edits.
 */
export function localPlan(
  files,
  graph,
  present,
  baseGraph = graph,
  platform = process.platform,
  repo,
) {
  const plan = decide(
    files,
    graph,
    baseGraph,
    repo ? { event: "pull_request", repo } : undefined,
  );
  const presentSet = new Set(present);
  const code = present.filter((p) => /\.[cm]?[jt]sx?$/.test(p));
  const selected = new Set(
    present.filter(
      (p) =>
        /\.test\.[cm]?[jt]sx?$/.test(p) &&
        (files.includes(p) ||
          // Any extension: a data file such as tests/quarantine.json selects its validator.
          files.some((f) => p.startsWith(f.replace(/\.[^./]+$/, "") + "."))),
    ),
  );
  if (repo?.tracked?.length) {
    const isFastTest = (p) =>
      presentSet.has(p) &&
      /\.test\.[cm]?[jt]sx?$/.test(p) &&
      !realBrowserTests.includes(p) &&
      !slowSuffix.test(p) &&
      (platform === "darwin" || !darwinOnlyTests.includes(p));
    const edges = importEdges(repo.tracked, repo.read);
    const reverse = reverseEdges(edges.files);
    for (const file of files) {
      for (const importer of importers(file, reverse)) {
        if (isFastTest(importer)) selected.add(importer);
      }
    }
    for (const [testFile, inputs] of Object.entries(testExtraInputs)) {
      if (isFastTest(testFile) && files.some((file) => inputs.some((input) => under(file, input))))
        selected.add(testFile);
    }
  }
  const tests = present.filter((p) => selected.has(p));
  const existing = files.filter((p) => presentSet.has(p));
  const commands = [];
  if (existing.length)
    commands.push(["exec", "prettier", "--check", "--ignore-unknown", "--", ...existing]);
  // .oxlintrc.json ignores the plugin author example; oxlint fails when every input is ignored.
  const changedCode = code.filter(
    (p) => files.includes(p) && !p.startsWith("packages/plugin-engine/apps/reference-example/"),
  );
  if (changedCode.length)
    commands.push(
      ["exec", "oxlint", "--deny-warnings", ...changedCode],
      [
        "exec",
        "oxlint",
        "-A",
        "all",
        "--type-aware",
        "-W",
        "typescript/no-floating-promises",
        "-D",
        "typescript/no-misused-promises",
        ...changedCode,
      ],
    );
  // The packages CI's build-types typechecks for this plan, filtered per workspace locally.
  const typecheck = plan.typecheck === "all" ? graph.map((p) => p.name) : plan.typecheck;
  if (typecheck.length)
    commands.push(
      [...typecheck.flatMap((n) => ["--filter", n]), "--if-present", "typecheck"],
      ["typecheck:tests"],
    );
  // Root test files belong to no workspace package; only typecheck:tests covers them.
  else if (files.some((p) => /^tests\/.*\.test\.tsx?$/.test(p))) commands.push(["typecheck:tests"]);
  const ordinary = tests.filter(
    (p) =>
      !realBrowserTests.includes(p) &&
      !slowSuffix.test(p) &&
      !/\.test\.[cm]js$/.test(p) &&
      (platform === "darwin" || !darwinOnlyTests.includes(p)),
  );
  const browser = tests.filter((p) => realBrowserTests.includes(p));
  const integration = tests.filter((p) => /\.integration\.test\./.test(p));
  const gui = tests.filter((p) => /\.gui\.test\./.test(p));
  // Only Windows can run these; elsewhere the native-windows CI lane does.
  const windows = platform === "win32" ? tests.filter((p) => /\.windows\.test\./.test(p)) : [];
  if (ordinary.length) commands.push(["pretest"], ["exec", "vitest", "run", ...ordinary]);
  if (browser.length) commands.push(["test:browser", ...browser]);
  if (integration.length) commands.push(["test:integration", "--", ...integration]);
  if (gui.length) commands.push(["test:vm", "--", "pnpm", "test:gui", "--", ...gui]);
  if (windows.length)
    commands.push(
      ["--filter", "@opensteer/desktop", "build:process-supervisor"],
      ["exec", "vitest", "run", "--config", "vitest.windows.config.ts", ...windows],
    );
  if (files.some((p) => p.startsWith("apps/agent-phone/")))
    commands.push([
      "exec",
      "./apps/agent-phone/gradlew",
      "-p",
      "apps/agent-phone",
      ":app:lint",
      ":app:testDebugUnitTest",
      ":app:assembleDebug",
      ":fixture:assembleDebug",
      "--no-daemon",
    ]);
  if (files.some((p) => p.startsWith("apps/desktop/native/")))
    commands.push(
      ["--filter", "@opensteer/desktop", "build:computer-use-helper"],
      ["--filter", "@opensteer/desktop", "build:passwords-broker"],
    );
  const nodeTests = tests.filter((p) => /\.test\.[cm]js$/.test(p));
  if (nodeTests.length) commands.push(["exec", "node", "--test", ...nodeTests]);
  return { ...plan, tests, commands };
}
