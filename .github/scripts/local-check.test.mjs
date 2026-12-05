import { test } from "node:test";
import assert from "node:assert/strict";
import { localPlan } from "./local-check.mjs";
test("changed and sibling tests, owning reverse dependents, without workspace builds", () => {
  const p = localPlan(
    ["packages/a/value.ts"],
    [
      { name: "a", dir: "packages/a", deps: [], coverage: [] },
      { name: "b", dir: "packages/b", deps: ["a"], coverage: [] },
    ],
    ["packages/a/value.test.ts"],
  );
  assert.deepEqual(p.tests, ["packages/a/value.test.ts"]);
  assert.ok(p.commands.some((c) => c.includes("b")));
  assert.ok(!p.commands.some((c) => c.includes("build")));
});
const fullSuite = ["format:check", "lint", "typecheck", "build", "test", "test:integration"];
const runsFullSuite = (p) => p.commands.some((c) => c.length === 1 && fullSuite.includes(c[0]));
test("unknown keeps CI's full flag and reason without full local commands", () => {
  const p = localPlan(["mystery"], [], []);
  assert.ok(p.full);
  assert.ok(p.reasons.length);
  assert.ok(!runsFullSuite(p));
});
test("an unknown input runs the changed-file checks and every workspace typecheck, not CI's full suite", () => {
  const file = "mystery.txt";
  const p = localPlan([file], [{ name: "a", dir: "packages/a", deps: [], coverage: [] }], [file]);
  assert.ok(p.full);
  assert.ok(p.reasons.includes(`unknown path: ${file}`));
  assert.ok(!runsFullSuite(p));
  assert.ok(p.commands.some((c) => c.includes("prettier") && c.includes(file)));
  assert.ok(
    p.commands.some((c) => c.includes("--filter") && c.includes("a") && c.at(-1) === "typecheck"),
  );
  assert.ok(p.commands.some((c) => c.length === 1 && c[0] === "typecheck:tests"));
});
test("routes integration and GUI siblings through their owned launchers", () => {
  const p = localPlan(
    ["packages/a/value.ts"],
    [{ name: "a", dir: "packages/a", deps: [], coverage: [] }],
    ["packages/a/value.integration.test.ts", "packages/a/value.gui.test.ts"],
  );
  assert.ok(p.commands.some((c) => c[0] === "test:integration"));
  assert.ok(p.commands.some((c) => c[0] === "test:vm"));
  assert.ok(
    !p.commands.some((c) => c.includes("vitest") && c.some((a) => a.includes(".gui.test."))),
  );
});
test("Windows-real siblings run through the Windows config, and only on Windows", () => {
  const files = ["packages/a/value.ts"];
  const graph = [{ name: "a", dir: "packages/a", deps: [], coverage: [] }];
  const present = ["packages/a/value.windows.test.ts"];
  const windows = localPlan(files, graph, present, graph, "win32").commands;
  assert.ok(
    windows.some(
      (c) =>
        c.includes("vitest.windows.config.ts") && c.includes("packages/a/value.windows.test.ts"),
    ),
  );
  const mac = localPlan(files, graph, present, graph, "darwin").commands;
  assert.ok(!mac.some((c) => c.some((a) => a.includes(".windows.test."))));
});
test("Node fixture tests run through Node even for global CI inputs", () => {
  const p = localPlan([".github/scripts/a.mjs"], [], [".github/scripts/a.test.mjs"]);
  assert.ok(
    p.commands.some(
      (c) => c.includes("node") && c.includes("--test") && c.includes(".github/scripts/a.test.mjs"),
    ),
  );
});
test("a root test edit alone still runs the test typecheck", () => {
  const p = localPlan(["tests/foo.test.ts"], [], ["tests/foo.test.ts"]);
  assert.equal(p.full, false);
  assert.ok(p.commands.some((c) => c.length === 1 && c[0] === "typecheck:tests"));
});
test("runs the Android wrapper from the workspace root without requiring an Android package manifest", () => {
  const p = localPlan(["apps/agent-phone/app/src/main/AndroidManifest.xml"], [], []);
  const android = p.commands.find((command) => command.some((arg) => arg.endsWith("gradlew")));
  assert.deepEqual(android?.slice(0, 5), [
    "exec",
    "./apps/agent-phone/gradlew",
    "-p",
    "apps/agent-phone",
    ":app:lint",
  ]);
});

test("listed browser edits and source siblings run once through test:browser", async () => {
  const { realBrowserTests } = await import("./ci-test-files.mjs");
  for (const file of realBrowserTests) {
    const source = file.replace(/\.test\.tsx?$/, ".ts");
    for (const changed of [file, source]) {
      const plan = localPlan([changed], [], [source, file]);
      assert.deepEqual(
        plan.commands.filter((command) => command[0] === "test:browser"),
        [["test:browser", file]],
      );
      assert.ok(
        !plan.commands.some((command) => command.includes("vitest") && command.includes(file)),
      );
    }
  }
});
test("typechecks what CI would, including a test-only owner and a root config", () => {
  const graph = [{ name: "a", dir: "packages/a", deps: [], coverage: [] }];
  const filtered = (p) =>
    p.commands.some((c) => c.includes("--filter") && c.includes("a") && c.at(-1) === "typecheck");
  // A test-only edit leaves `affected` empty but still typechecks its owner.
  assert.ok(filtered(localPlan(["packages/a/value.test.ts"], graph, ["packages/a/value.test.ts"])));
  assert.ok(filtered(localPlan(["tsconfig.json"], graph, [])));
});

test("plugin engine packages get the same lint and typecheck as every package", () => {
  const file = "packages/plugin-engine/sdk/src/index.ts";
  const plan = localPlan(
    [file],
    [
      {
        name: "@opensteer/plugin-engine-sdk",
        dir: "packages/plugin-engine/sdk",
        deps: [],
        coverage: [],
      },
    ],
    [file],
  );
  assert.ok(plan.commands.some((command) => command.includes("typecheck")));
  assert.ok(plan.commands.some((command) => command.includes("oxlint")));
});
test("a change only to the lint-ignored plugin example is format-checked and not linted", () => {
  const file = "packages/plugin-engine/apps/reference-example/index.ts";
  const p = localPlan(
    [file],
    [{ name: "apps", dir: "packages/plugin-engine/apps", deps: [], coverage: [] }],
    [file],
  );
  assert.ok(p.commands.some((c) => c.includes("prettier") && c.includes(file)));
  assert.ok(!p.commands.some((c) => c.includes("oxlint")));
});

test("follows the import graph for unit and Node tests while keeping slow lanes out", () => {
  const sources = new Map([
    ["packages/a/leaf.ts", "export const x = 1;\n"],
    ["packages/a/mid.ts", 'export { x } from "./leaf.js";\n'],
    ["packages/a/consumer.test.ts", 'import { x } from "./mid.js";\n'],
    ["packages/a/slow.integration.test.ts", 'import { x } from "./leaf.js";\n'],
    ["packages/a/slow.gui.test.ts", 'import { x } from "./leaf.js";\n'],
    [".github/scripts/helper.mjs", "export const y = 2;\n"],
    [".github/scripts/consumer.test.mjs", 'import { y } from "./helper.mjs";\n'],
  ]);
  const present = [...sources.keys()];
  const repo = { tracked: present, read: (file) => sources.get(file), readBase: () => undefined };
  const graph = [{ name: "a", dir: "packages/a", deps: [], coverage: ["tests", "integration"] }];
  const plan = localPlan(
    ["packages/a/leaf.ts", ".github/scripts/helper.mjs"],
    graph,
    present,
    graph,
    "linux",
    repo,
  );
  assert.deepEqual(plan.tests, ["packages/a/consumer.test.ts", ".github/scripts/consumer.test.mjs"]);
  assert.ok(
    plan.commands.some(
      (c) => c.includes("vitest") && c.includes("packages/a/consumer.test.ts"),
    ),
  );
  assert.ok(
    plan.commands.some(
      (c) => c.includes("node") && c.includes("--test") && c.includes(".github/scripts/consumer.test.mjs"),
    ),
  );
  assert.ok(!plan.commands.some((c) => c[0] === "test:integration"));
  assert.ok(!plan.commands.some((c) => c[0] === "test:vm"));
});
