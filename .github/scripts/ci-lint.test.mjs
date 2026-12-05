import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { lintGroups, prettierCommands } from "./ci-lint.mjs";

test("prettier checks only changed files on pull_request unless config or manifests changed", () => {
  const pr = prettierCommands({
    event: "pull_request",
    changedFiles: ["apps/host/src/main.ts", "docs/readme.md"],
    existingFiles: ["apps/host/src/main.ts", "docs/readme.md"],
  });
  assert.equal(pr.length, 1);
  assert.deepEqual(pr[0].args, [
    "exec",
    "prettier",
    "--check",
    "--ignore-unknown",
    "--",
    "apps/host/src/main.ts",
    "docs/readme.md",
  ]);

  for (const trigger of [".prettierrc.json", ".prettierignore", "package.json", "pnpm-lock.yaml"]) {
    const widened = prettierCommands({
      event: "pull_request",
      changedFiles: ["apps/host/src/main.ts", trigger],
      existingFiles: ["apps/host/src/main.ts", trigger],
    });
    assert.deepEqual(widened, [{ label: "format:check", command: "pnpm", args: ["format:check"] }]);
  }

  for (const event of ["push", "schedule", "workflow_dispatch", ""]) {
    const full = prettierCommands({
      event,
      changedFiles: ["apps/host/src/main.ts"],
      existingFiles: ["apps/host/src/main.ts"],
    });
    assert.deepEqual(full, [{ label: "format:check", command: "pnpm", args: ["format:check"] }]);
  }

  // Deletion-only PRs skip prettier cleanly instead of passing empty arguments.
  assert.deepEqual(
    prettierCommands({ event: "pull_request", changedFiles: ["deleted.ts"], existingFiles: [] }),
    [],
  );
});

test("lintGroups preserves every required check and runs independent groups concurrently", () => {
  const groups = lintGroups({
    event: "schedule",
    changedFiles: [],
    existingFiles: [],
  });
  assert.deepEqual(
    groups.map((group) => group.name),
    ["format", "oxlint", "policy-and-ci-tests"],
  );
  const allArgs = groups.flatMap((group) =>
    group.steps.map((step) => `${step.command} ${step.args.join(" ")}`),
  );
  for (const expected of [
    "format:check",
    "pnpm lint",
    "audit --prod --audit-level=high",
    "casa-readiness-check.test.mjs",
    "casa-readiness-check.mjs",
    "ci-stable-api.mjs",
    "scripts/quarantine.ts",
    "tests/product-name-spelling.test.ts",
    ".github/scripts/ci-check.test.mjs",
    "fork-safety.mjs .github/workflows/ci.yml",
  ]) {
    assert.ok(
      allArgs.some((cmd) => cmd.includes(expected)),
      `Missing lint check: ${expected}`,
    );
  }
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const lintStep = workflow.jobs.lint.steps.find((step) =>
    (step.run ?? "").includes("ci-lint.mjs"),
  );
  assert.ok(lintStep, "lint job must invoke .github/scripts/ci-lint.mjs");
  assert.equal(lintStep.env?.CI_EVENT, "${{ github.event_name }}");
});
