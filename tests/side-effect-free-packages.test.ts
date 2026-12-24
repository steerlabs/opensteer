import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-5";
import { describe, expect, it } from "vitest";

/**
 * A package marked `"sideEffects": false` lets every bundler drop the modules of it whose exports
 * go unused, so a service does not build thousands of schemas it never reads. A module that is
 * there for what it does as it loads would be dropped as well, without a word. These packages
 * therefore have none, and nobody imports one of their modules for that.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const marked = globSync("packages/*/package.json", { cwd: root }).flatMap((file) => {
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

/** What a file imports without taking anything from it. */
function importedForEffect(file: string, text: string): readonly string[] {
  return parse(file, text).statements.flatMap((statement) =>
    ts.isImportDeclaration(statement) &&
    !statement.importClause &&
    ts.isStringLiteral(statement.moduleSpecifier)
      ? [statement.moduleSpecifier.text]
      : [],
  );
}

/** The marked package a specifier leads into, if any. */
function markedPackage(file: string, specifier: string): string | undefined {
  const target = path.posix.join(path.posix.dirname(file), specifier);
  return marked.find(({ directory, name }) =>
    specifier.startsWith(".")
      ? target.startsWith(`${directory}/`)
      : specifier === name || specifier.startsWith(`${name}/`),
  )?.name;
}

/** Statements that only say what a module holds. Any other one does something as it loads. */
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

function doneOnLoad(file: string, text: string): readonly string[] {
  const source = parse(file, text);
  return source.statements
    .filter(({ kind }) => !declares.has(kind))
    .map((statement) => {
      const { line } = source.getLineAndCharacterOfPosition(statement.getStart(source));
      return `${file}:${line + 1} ${statement.getText(source).split("\n")[0]}`;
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

  it("have no module that anybody imports for its effect", () => {
    // Parsing every file of the repository would take a minute; few import this way at all.
    const candidates = git(
      "grep",
      "--untracked",
      "-lzE",
      "^[[:space:]]*import[[:space:]]*[\"']",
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

  it("have no module that does something as it loads", () => {
    const modules = git(
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...marked.flatMap(({ directory }) => code.map((pattern) => `${directory}/src/${pattern}`)),
    ).filter((file) => !/\.test\.|test-support|\/test-fixtures\//u.test(file));
    expect(modules.length).toBeGreaterThan(200);
    const found = modules.flatMap((file) =>
      doneOnLoad(file, readFileSync(path.join(root, file), "utf8")),
    );
    expect(found).toEqual([]);
  });

  it("would be told apart from ones that are not", () => {
    const text = `import "./register.js";\nimport { used } from "./used.js";\nglobalThis.x = used;\nexport const y = 1;`;
    const file = "packages/protocol/src/example.ts";
    expect(importedForEffect(file, text)).toEqual(["./register.js"]);
    expect(markedPackage(file, "./register.js")).toBe("@opensteer/protocol");
    expect(markedPackage("apps/host/src/main.ts", "@opensteer/core/ids")).toBe("@opensteer/core");
    expect(markedPackage("apps/host/src/main.ts", "./protocol.js")).toBeUndefined();
    expect(doneOnLoad(file, text)).toEqual([`${file}:3 globalThis.x = used;`]);
  });
});
