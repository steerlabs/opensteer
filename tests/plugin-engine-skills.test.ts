import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import ts from "typescript-5";
import { expect, test } from "vitest";
import { agentTools } from "../packages/agent-tools/src/tools/index.js";
import { pluginEngineIntro } from "../packages/plugin-engine/app-templates/src/implementation/pluginEngine-intro.gen.ts";
import { pluginEngineSkillDigests } from "../packages/plugin-engine/app-templates/src/implementation/pluginEngine-skill-digests.gen.ts";

const root = "packages/plugin-engine/app-templates/pluginEngine/skills";
const files = (readdirSync(root, { recursive: true }) as string[])
  .map((path) => path.split("\\").join(posix.sep))
  .filter((path) => path.endsWith(".md"))
  .sort()
  .map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }));

const stripFrontmatter = (markdown: string) => {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/u);
  return (match ? markdown.slice(match[0].length) : markdown).trim();
};

const headingSlug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/gu, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/gu, "-");

const extractHeadings = (markdown: string) => {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/u)) {
    if (/^```|^~~~/u.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*$/u);
    if (!match) continue;
    const base = headingSlug(match[1]!);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
};

const extractTsBlocks = (path: string, markdown: string) => {
  const blocks: { fileName: string; source: string; line: number }[] = [];
  const regex = /^```(ts|tsx)\r?\n([\s\S]*?)^```/gmu;
  let index = 0;
  for (const match of markdown.matchAll(regex)) {
    const ext = match[1]!;
    const source = match[2]!;
    const line = markdown.slice(0, match.index ?? 0).split(/\r?\n/u).length;
    blocks.push({
      fileName: `__skill_example_${path.replace(/[^a-zA-Z0-9]+/gu, "_")}_${index}.${ext}`,
      source,
      line,
    });
    index += 1;
  }
  return blocks;
};

test("the engine's skills send agents only to what Opensteer offers", () => {
  const tools = new Set(agentTools.map((tool) => tool.name));
  const forbidden = /`pluginEngine apps`|`pluginEngine` CLI|npm `|@beta`/u;
  for (const { path, text } of files) {
    // No command-line tool or npm package ships with the engine; deploying from a shell goes
    // through Opensteer's own install tool.
    expect(text, path).not.toMatch(forbidden);
    expect(text, path).not.toMatch(/node_modules\/apps\//u);
    for (const [name] of text.matchAll(/\bopensteer_[a-z_]+/gu))
      expect(tools.has(name as never), `${path} names ${name}`).toBe(true);
  }
  expect(pluginEngineIntro, "pluginEngineIntro").not.toMatch(forbidden);
});

test("the published skill digests match the skill files", () => {
  expect(
    Object.fromEntries(
      files.map(({ path, text }) => [path, createHash("sha256").update(text).digest("hex")]),
    ),
  ).toEqual(pluginEngineSkillDigests);
});

test("the generated MCP intro matches pluginEngine/SKILL.md without frontmatter", () => {
  const entry = files.find((file) => file.path === "pluginEngine/SKILL.md");
  expect(entry).toBeDefined();
  expect(pluginEngineIntro).toBe(stripFrontmatter(entry!.text));
});

test("relative links and heading anchors across skill files resolve", () => {
  const headingsByPath = new Map(files.map(({ path, text }) => [path, extractHeadings(text)]));
  for (const { path, text } of files) {
    const withoutCode = text.replace(/^```[\s\S]*?^```/gmu, "");
    for (const match of withoutCode.matchAll(/\[[^\]]+\]\(([^)]+)\)/gu)) {
      const target = match[1]!;
      if (/^(?:https?:|mailto:)/u.test(target)) continue;
      const [filePart, anchor] = target.split("#");
      const resolved = filePart ? posix.normalize(posix.join(dirname(path), filePart)) : path;
      expect(headingsByPath.has(resolved), `${path} links to missing file ${target}`).toBe(true);
      if (anchor) {
        expect(
          headingsByPath.get(resolved)?.has(anchor),
          `${path} links to missing anchor ${target}`,
        ).toBe(true);
      }
    }
  }
});

test("TypeScript examples in active skills typecheck against the apps SDK", () => {
  const appsRoot = resolve("packages/plugin-engine/apps");
  const virtualSources = new Map<string, { source: string; origin: string }>();

  for (const { path, text } of files) {
    if (path.includes("/upgrades/")) continue;
    for (const block of extractTsBlocks(path, text)) {
      const virtualPath = resolve(appsRoot, block.fileName).split("\\").join("/");
      virtualSources.set(virtualPath, { source: block.source, origin: `${path}:${block.line}` });
    }
  }

  expect(virtualSources.size).toBeGreaterThan(0);

  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    types: [],
  };

  const baseHost = ts.createCompilerHost(options, true);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (fileName) =>
      virtualSources.has(fileName.split("\\").join("/")) || baseHost.fileExists(fileName),
    readFile: (fileName) =>
      virtualSources.get(fileName.split("\\").join("/"))?.source ?? baseHost.readFile(fileName),
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      const entry = virtualSources.get(fileName.split("\\").join("/"));
      if (entry) return ts.createSourceFile(fileName, entry.source, languageVersion, true);
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
  };

  const program = ts.createProgram([...virtualSources.keys()], options, host);
  const diagnostics = [...virtualSources.keys()].flatMap((fileName) => {
    const sourceFile = program.getSourceFile(fileName);
    if (!sourceFile) return [];
    return [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ];
  });

  const formatted = diagnostics.map((diag) => {
    const file = diag.file!;
    const meta = virtualSources.get(file.fileName.split("\\").join("/"))!;
    const { line, character } = file.getLineAndCharacterOfPosition(diag.start ?? 0);
    return `${meta.origin} (+${line + 1}:${character + 1}): ${ts.flattenDiagnosticMessageText(diag.messageText, "\n")}`;
  });

  expect(formatted).toEqual([]);
  // oxlint-disable-next-line opensteer/no-unit-test-timeout -- Typechecks repository sources, which can exceed 5s on a busy machine.
}, 30_000);
