import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { lintGroups } from "./ci-lint.mjs";

const full = [["pnpm", "format:check"]];

test("a pull request checks the format of only the files it adds or changes", () => {
  const files = ["apps/host/src/main.ts", "docs/readme.md", ".claude/skills"];
  assert.deepEqual(lintGroups("pull_request", files, (file) => file !== ".claude/skills").format, [
    ["pnpm", "exec", "prettier", "--check", "--ignore-unknown", "--", ...files.slice(0, 2)],
  ]);
  assert.deepEqual(lintGroups("pull_request", []).format, []);
  // Unknown changes, or ones that change how Prettier formats everything, check every file.
  assert.deepEqual(lintGroups("pull_request", null).format, full);
  for (const file of [
    ".prettierrc.json",
    ".prettierignore",
    "apps/web/.editorconfig",
    "package.json",
    "pnpm-lock.yaml",
  ])
    assert.deepEqual(lintGroups("pull_request", ["a.ts", file]).format, full, file);
  for (const event of ["push", "schedule", "workflow_dispatch", undefined])
    assert.deepEqual(lintGroups(event, ["a.ts"]).format, full);
});

test("the lint job runs every check it ran one after another", () => {
  const commands = Object.values(lintGroups("push", null))
    .flat()
    .map((command) => command.join(" "));
  for (const expected of [
    "pnpm format:check",
    "pnpm lint",
    "pnpm audit --prod --audit-level=high",
    "node --test scripts/security/casa-readiness-check.test.mjs",
    "node scripts/security/casa-readiness-check.mjs",
    "node .github/scripts/ci-released-api.mjs",
    "pnpm exec tsx scripts/quarantine.ts",
    "pnpm exec tsx scripts/account-wire.ts",
    "pnpm exec vitest run tests/product-name-spelling.test.ts tests/docs-references.test.ts tests/telemetry-docs.test.ts apps/control-plane/src/server/monitoring-files.test.ts",
    "node .github/scripts/fork-safety.mjs .github/workflows/ci.yml",
  ])
    assert.ok(commands.includes(expected), expected);
  assert.ok(commands.some((command) => command.includes(" .github/scripts/ci-lint.test.mjs ")));
  const step = parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs.lint.steps.find(
    (entry) => entry.run?.includes("ci-lint.mjs"),
  );
  assert.equal(step.env.CI_EVENT, "${{ github.event_name }}");
});

test("checks a refreshed wire snapshot against the PR base in the full checkout", () => {
  const checks = (files) =>
    lintGroups("pull_request", files)
      .policy.flat()
      .includes("packages/protocol/src/personal-wire.test.ts");
  assert.ok(checks(["packages/protocol/src/personal-wire.baseline.json"]));
  assert.ok(checks(null));
  assert.ok(!checks(["README.md"]));
});
