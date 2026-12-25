import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-5";
import { describe, expect, it } from "vitest";

/**
 * A package marked `"sideEffects": false` lets every bundler drop the modules of it whose exports
 * go unused, so a service does not build thousands of schemas it never reads. A module that is
 * there for what it does as it loads would be dropped as well, without a word.
 *
 * This finds the plain ways to write one: an import that takes nothing, a statement that runs, a
 * class's static block. It does not follow what an initializer calls (`const x = register()`),
 * which takes a judgement of its own.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const marked = globSync("packages/**/package.json", {
  cwd: root,
  exclude: (name) => /(?:^|\/)(?:node_modules|dist)$/u.test(name),
}).flatMap((file) => {
  const manifest = JSON.parse(readFileSync(path.join(root, file), "utf8")) as {
    readonly name: string;
    readonly sideEffects?: unknown;
  };
  return manifest.sideEffects === false
    ? [{ directory: path.dirname(file), name: manifest.name }]
    : [];
});
const code = ["*.ts", "*.tsx", "*.mts", "*.mjs", "*.js"];
const git = (...command: readonly string[]) =>
  execFileSync("git", command, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((file) => file && existsSync(path.join(root, file)));

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.ESNext);
}

/** What a file imports without taking anything from it: `import "x"` and `import {} from "x"`. */
function importedForEffect(file: string, text: string): readonly string[] {
  return parse(file, text).statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      return [];
    const { importClause } = statement;
    const bindings = importClause?.namedBindings;
    const takesNothing =
      !importClause ||
      (!importClause.isTypeOnly &&
        !importClause.name &&
        bindings !== undefined &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length === 0);
    return takesNothing ? [statement.moduleSpecifier.text] : [];
  });
}

/** The marked package a specifier leads into, if any. */
function markedPackage(file: string, specifier: string): string | undefined {
  const target = path.posix.join(path.posix.dirname(file), specifier);
  return marked.find(({ directory, name }) =>
    specifier.startsWith(".")
      ? target.startsWith(`${directory}/src/`)
      : specifier === name || specifier.startsWith(`${name}/`),
  )?.name;
}

/** Modules with statements that run and may still be dropped. */
const known = new Set([
  // Each is the entry of a build of its own, and a bundler keeps an entry whole.
  "packages/plugin-engine/apps/src/browser/account-notice.ts",
  "packages/plugin-engine/apps/src/browser/app-failure.ts",
  "packages/plugin-engine/apps/src/browser/app-watch.ts",
  // They finish what the module itself declares, which stays or goes with it.
  "packages/plugin-engine/apps/src/implementation/inflate.ts",
  "packages/plugin-engine/catalog/src/contracts/catalog.ts",
]);

/** Statements that say what a module holds. Any other one runs as the module loads. */
const declares = new Set([
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.ExportAssignment,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.VariableStatement,
]);

function runsOnLoad(file: string, text: string): readonly string[] {
  const source = parse(file, text);
  return source.statements
    .flatMap((statement): readonly ts.Node[] =>
      ts.isClassDeclaration(statement)
        ? statement.members.filter(ts.isClassStaticBlockDeclaration)
        : declares.has(statement.kind)
          ? []
          : [statement],
    )
    .map((node) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      return `${file}:${line + 1} ${node.getText(source).split("\n")[0]}`;
    });
}

describe("side-effect-free packages", () => {
  it("are marked where it saves a service memory", () => {
    expect(marked.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "@opensteer/core",
        "@opensteer/integration-core",
        "@opensteer/protocol",
        "@opensteer/shared",
      ]),
    );
  });

  it("are never imported without taking anything", () => {
    // Parsing every file of the repository would take a minute; few import this way at all.
    const candidates = git(
      "grep",
      "--untracked",
      "-lzE",
      "^[[:space:]]*import[[:space:]]*([{][[:space:]]*[}][[:space:]]*from[[:space:]]*)?[\"']",
      "--",
      ...code,
    );
    expect(candidates.length).toBeGreaterThan(0);
    const found = candidates.flatMap((file) =>
      importedForEffect(file, readFileSync(path.join(root, file), "utf8"))
        .filter((specifier) => markedPackage(file, specifier))
        .map((specifier) => `${file} imports ${specifier}`),
    );
    expect(found).toEqual([]);
  });

  it("hold no statement that runs as they load, and no static block", () => {
    const modules = git(
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...marked.flatMap(({ directory }) => code.map((pattern) => `${directory}/src/${pattern}`)),
    ).filter((file) => !known.has(file) && !/\.test\.|test-support|\/test-fixtures\//u.test(file));
    expect(modules.length).toBeGreaterThan(200);
    const found = modules.flatMap((file) =>
      runsOnLoad(file, readFileSync(path.join(root, file), "utf8")),
    );
    expect(found).toEqual([]);
  });

  it("would be told apart from ones that are not", () => {
    const file = "packages/protocol/src/example.ts";
    const text = [
      'import "./register.js";',
      'import {} from "./empty.js";',
      'import type {} from "./types.js";',
      'import { used } from "./used.js";',
      "globalThis.x = used;",
      "register(used);",
      "export class Known {",
      "  static { register(Known); }",
      "}",
      "if (used) register();",
      "export const y = 1;",
    ].join("\n");
    expect(importedForEffect(file, text)).toEqual(["./register.js", "./empty.js"]);
    expect(markedPackage(file, "./register.js")).toBe("@opensteer/protocol");
    expect(markedPackage("apps/host/src/main.ts", "@opensteer/core/ids")).toBe("@opensteer/core");
    expect(markedPackage("apps/host/src/main.ts", "./protocol.js")).toBeUndefined();
    expect(runsOnLoad(file, text)).toEqual([
      `${file}:5 globalThis.x = used;`,
      `${file}:6 register(used);`,
      `${file}:8 static { register(Known); }`,
      `${file}:10 if (used) register();`,
    ]);
  });
});
