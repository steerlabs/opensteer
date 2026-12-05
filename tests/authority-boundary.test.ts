import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse as parseModule } from "@babel/parser";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

/**
 * Authority is resolved in one module (`packages/database/src/resource-access.ts`), and an
 * authority or mode lookup never falls back to `"full-access"`.
 */

const fullAccessScanRoots = [
  "apps/host/src",
  "packages/database/src",
  "packages/core/src",
  "packages/orchestration/src",
] as const;

const authorityOnlyFunctions = new Set([
  "admitExecution",
  "authorizeTarget",
  "admitCommand",
  "readConnectionStanding",
  "executionEnvironmentAdmitted",
  "lineageHoldsComputer",
  "admitAppVisitor",
]);

const authorityModule = "packages/database/src/resource-access.ts";

/**
 * Modules where `DEFAULT_THREAD_ACCESS_MODE` (`"full-access"`) must never be imported or used:
 * these decide admission, standing, commands, direct work, or target authorization.
 */
const noDefaultFullAccessPrefixes = [
  "packages/database/src/resource-access.ts",
  "packages/database/src/connection-",
  "packages/database/src/agent-connection-",
  "packages/database/src/bridge-",
  "apps/host/src/mcp/",
  "apps/host/src/agent-sessions/",
  "apps/host/src/commands/",
  "apps/host/src/shell/",
  "apps/host/src/browser/",
  "apps/host/src/tabs/",
] as const;

interface SyntaxNode {
  readonly type: string;
  readonly loc?: { readonly start: { readonly line: number } } | null;
  readonly [key: string]: unknown;
}

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: "full-access-fallback" | "default-mode-in-authority" | "duplicate-authority";
  readonly detail: string;
}

function isNode(value: unknown): value is SyntaxNode {
  return (
    typeof value === "object" && value !== null && typeof (value as SyntaxNode).type === "string"
  );
}

function walk(node: SyntaxNode, visit: (node: SyntaxNode) => void): void {
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "extra") continue;
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, visit);
    } else if (isNode(value)) walk(value, visit);
  }
}

function isFullAccessLiteral(node: unknown): boolean {
  return isNode(node) && node.type === "StringLiteral" && node["value"] === "full-access";
}

function identifierName(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Identifier") return String(node["name"] ?? "");
  return null;
}

function sourcesUnder(directory: string): string[] {
  const absolute = path.join(repositoryRoot, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.tsx?$/u.test(entry.name) &&
        !/\.(?:test|test-support|fixture)\.tsx?$/u.test(entry.name) &&
        !entry.name.endsWith(".d.ts"),
    )
    .map((entry) =>
      path.posix.join(
        directory,
        path.relative(absolute, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      ),
    );
}

function isNoDefaultFullAccessModule(file: string): boolean {
  return noDefaultFullAccessPrefixes.some((prefix) => file === prefix || file.startsWith(prefix));
}

function scanSource(file: string, source: string): Violation[] {
  const parsed = parseModule(source, {
    sourceType: "module",
    plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
    attachComment: false,
    errorRecovery: true,
  });
  const violations: Violation[] = [];
  const disallowDefaultMode = isNoDefaultFullAccessModule(file);

  walk(parsed.program as unknown as SyntaxNode, (node) => {
    const line = node.loc?.start.line ?? 0;

    // `x ?? "full-access"` or `x || "full-access"`
    if (
      node.type === "LogicalExpression" &&
      (node["operator"] === "??" || node["operator"] === "||") &&
      isFullAccessLiteral(node["right"])
    ) {
      violations.push({
        file,
        line,
        rule: "full-access-fallback",
        detail: `${String(node["operator"])} "full-access"`,
      });
    }

    // Default parameter `(mode = "full-access")` or destructuring default `{ mode = "full-access" }`
    if (node.type === "AssignmentPattern" && isFullAccessLiteral(node["right"])) {
      violations.push({
        file,
        line,
        rule: "full-access-fallback",
        detail: '= "full-access"',
      });
    }

    // `DEFAULT_THREAD_ACCESS_MODE` inside authority / admission / command / session modules
    if (disallowDefaultMode) {
      if (
        node.type === "ImportSpecifier" &&
        identifierName(node["imported"]) === "DEFAULT_THREAD_ACCESS_MODE"
      ) {
        violations.push({
          file,
          line,
          rule: "default-mode-in-authority",
          detail: "import DEFAULT_THREAD_ACCESS_MODE",
        });
        return;
      }
      if (
        node.type === "Identifier" &&
        node["name"] === "DEFAULT_THREAD_ACCESS_MODE" &&
        !violations.some((v) => v.line === line && v.rule === "default-mode-in-authority")
      ) {
        violations.push({
          file,
          line,
          rule: "default-mode-in-authority",
          detail: "DEFAULT_THREAD_ACCESS_MODE",
        });
      }
    }

    // Re-declaring any core authority entrypoint outside `packages/database/src/resource-access.ts`
    if (file !== authorityModule) {
      if (node.type === "FunctionDeclaration") {
        const name = identifierName(node["id"]);
        if (name && authorityOnlyFunctions.has(name)) {
          violations.push({
            file,
            line,
            rule: "duplicate-authority",
            detail: name,
          });
        }
      } else if (node.type === "VariableDeclarator") {
        const name = identifierName(node["id"]);
        if (name && authorityOnlyFunctions.has(name)) {
          const init = node["init"];
          if (
            isNode(init) &&
            (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")
          ) {
            violations.push({
              file,
              line,
              rule: "duplicate-authority",
              detail: name,
            });
          }
        }
      }
    }
  });

  return violations;
}

describe("authority boundary", () => {
  const files = fullAccessScanRoots.flatMap(sourcesUnder);

  it("never falls back to full-access, never uses DEFAULT_THREAD_ACCESS_MODE in authority modules, and defines core authority functions only in resource-access.ts", () => {
    const violations = files.flatMap((file) => {
      const source = readFileSync(path.join(repositoryRoot, file), "utf8");
      if (
        !source.includes("full-access") &&
        !source.includes("DEFAULT_THREAD_ACCESS_MODE") &&
        ![...authorityOnlyFunctions].some((name) => source.includes(name))
      ) {
        return [];
      }
      return scanSource(file, source).map(
        ({ file: f, line, rule, detail }) => `${f}:${line} ${rule} ${detail}`,
      );
    });
    expect(violations).toEqual([]);
  });

  it("defines every core authority entrypoint in packages/database/src/resource-access.ts", () => {
    const source = readFileSync(path.join(repositoryRoot, authorityModule), "utf8");
    const parsed = parseModule(source, {
      sourceType: "module",
      plugins: ["typescript"],
      attachComment: false,
    });
    const declared = new Set<string>();
    walk(parsed.program as unknown as SyntaxNode, (node) => {
      if (node.type === "FunctionDeclaration") {
        const name = identifierName(node["id"]);
        if (name) declared.add(name);
      } else if (node.type === "VariableDeclarator") {
        const name = identifierName(node["id"]);
        if (name) declared.add(name);
      }
    });
    for (const name of authorityOnlyFunctions) {
      expect(declared.has(name), `missing ${name} in ${authorityModule}`).toBe(true);
    }
  });

  it("catches full-access fallbacks, default parameters, DEFAULT_THREAD_ACCESS_MODE in authority modules, and duplicate authority declarations", () => {
    expect(
      scanSource(
        "apps/host/src/mcp/bad.ts",
        [
          'import { DEFAULT_THREAD_ACCESS_MODE } from "@opensteer/core";',
          'const a = caller.mode ?? "full-access";',
          'const b = caller.mode || "full-access";',
          'function check(mode = "full-access") { return mode; }',
          "const c = caller.mode ?? DEFAULT_THREAD_ACCESS_MODE;",
          "export function admitExecution() { return true; }",
          "export const authorizeTarget = () => true;",
        ].join("\n"),
      ).map(({ rule, detail }) => `${rule} ${detail}`),
    ).toEqual([
      "default-mode-in-authority import DEFAULT_THREAD_ACCESS_MODE",
      'full-access-fallback ?? "full-access"',
      'full-access-fallback || "full-access"',
      'full-access-fallback = "full-access"',
      "default-mode-in-authority DEFAULT_THREAD_ACCESS_MODE",
      "duplicate-authority admitExecution",
      "duplicate-authority authorizeTarget",
    ]);
  });

  it("allows explicit comparisons to full-access and thread defaults outside authority modules", () => {
    expect(
      scanSource(
        "packages/database/src/thread-store.ts",
        [
          'import { DEFAULT_THREAD_ACCESS_MODE } from "@opensteer/core";',
          'const isFull = mode === "full-access";',
          "const fallback = input.mode ?? DEFAULT_THREAD_ACCESS_MODE;",
          "export const value = isFull ? fallback : mode;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});
