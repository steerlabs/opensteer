import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse as parseModule } from "@babel/parser";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

/**
 * User-facing UI copy avoids "your own agent(s)" — say "Opensteer", "tasks", or "agents" instead.
 * Scans string literals, template text, and JSX text across UI and marketing sources (comments
 * are ignored so internal terminology in code comments is unaffected).
 */

const uiRoots = [
  "apps/web/src",
  "apps/mobile/src",
  "apps/desktop/src",
  "packages/client/src",
  "apps/control-plane/src",
  "apps/marketing",
] as const;

const forbiddenPhrase = /\byour own agents?\b/iu;

interface SyntaxNode {
  readonly type: string;
  readonly loc?: { readonly start: { readonly line: number } } | null;
  readonly [key: string]: unknown;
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

function sourcesUnder(directory: string): string[] {
  const absolute = path.join(repositoryRoot, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.(?:tsx?|html)$/u.test(entry.name) &&
        !/\.(?:test|test-support|fixture)\.tsx?$/u.test(entry.name) &&
        !entry.name.endsWith(".d.ts"),
    )
    .map((entry) =>
      path.posix.join(
        directory,
        path.relative(absolute, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      ),
    )
    .filter((file) => !/\/(?:mock|tests|journey)\//u.test(file));
}

function scanUiText(file: string, source: string): string[] {
  if (!forbiddenPhrase.test(source)) return [];
  if (file.endsWith(".html")) {
    return source
      .split("\n")
      .flatMap((line, index) =>
        forbiddenPhrase.test(line) ? [`${file}:${index + 1}: ${line.trim().slice(0, 120)}`] : [],
      );
  }
  const parsed = parseModule(source, {
    sourceType: "module",
    plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
    attachComment: false,
    errorRecovery: true,
  });
  const violations: string[] = [];
  walk(parsed.program as unknown as SyntaxNode, (node) => {
    const line = node.loc?.start.line ?? 0;
    if (node.type === "StringLiteral" || node.type === "JSXText") {
      const text = String(node["value"] ?? "");
      if (forbiddenPhrase.test(text)) {
        violations.push(`${file}:${line}: ${text.trim().slice(0, 120)}`);
      }
    } else if (node.type === "TemplateElement") {
      const value = node["value"] as
        { readonly cooked?: string; readonly raw?: string } | undefined;
      const text = value?.cooked ?? value?.raw ?? "";
      if (forbiddenPhrase.test(text)) {
        violations.push(`${file}:${line}: ${text.trim().slice(0, 120)}`);
      }
    }
  });
  return violations;
}

describe("user-facing UI wording boundary", () => {
  it('avoids "your own agent(s)" in user-facing UI strings', () => {
    const violations = uiRoots
      .flatMap(sourcesUnder)
      .flatMap((file) => scanUiText(file, readFileSync(path.join(repositoryRoot, file), "utf8")));
    expect(violations).toEqual([]);
  });

  it("catches string literals, template literals, and JSX text while ignoring comments", () => {
    expect(
      scanUiText(
        "screen.tsx",
        [
          "// Internal comment mentioning your own agents is allowed.",
          'const a = "Run tasks with your own agents.";',
          "const b = `Ask your own agent to handle ${name}`;",
          "export const View = () => <p>Choose what your own agents can see.</p>;",
          'export const ok = "Ask Opensteer or connected agents.";',
        ].join("\n"),
      ),
    ).toEqual([
      "screen.tsx:2: Run tasks with your own agents.",
      "screen.tsx:3: Ask your own agent to handle",
      "screen.tsx:4: Choose what your own agents can see.",
    ]);
  });
});
