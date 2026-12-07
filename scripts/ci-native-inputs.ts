/**
 * Writes .github/scripts/ci-native-inputs.json: for each native-mac task that runs
 * node, what its scripts and Vitest files statically import (the lane task also runs
 * the Darwin-only files, and Vitest loads its config), and for native-windows what its
 * build scripts, Vitest config and Windows-real files import. A workspace package counts
 * whole, manifest included, so a new module in it needs no regeneration. The
 * `changes` job stays dependency-free by reading this list;
 * tests/ci-native-inputs.test.ts fails when it is stale.
 *   pnpm exec tsx scripts/ci-native-inputs.ts
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { z } from "zod";
import {
  darwinOnlyTests,
  defaultTestExclude,
  windowsTestInclude,
} from "../.github/scripts/ci-test-files.mjs";

const root = path.resolve(import.meta.dirname, "..");
const configSchema = z.object({
  tasks: z.array(
    z.object({
      task: z.string(),
      scripts: z.array(z.string()).optional(),
      vitest: z.array(z.string()).optional(),
      lane: z.boolean().optional(),
    }),
  ),
});
const windowsSchema = z.object({ scripts: z.array(z.string()), vitest: z.array(z.string()) });
export const nativeInputsPath = path.join(root, ".github/scripts/ci-native-inputs.json");
// The list holds Git paths, with forward slashes even when generated on Windows.
const gitPath = (file: string) => file.split(path.sep).join("/");

/** Static import graph for `entries`, from one esbuild metafile pass. */
async function bundledGraph(entries: readonly string[]): Promise<Map<string, string[]>> {
  const result = await build({
    entryPoints: entries.map((entry) => path.join(root, entry)),
    // Several entries need an output directory; nothing is written.
    outdir: path.join(root, ".ci-native-inputs"),
    absWorkingDir: root,
    bundle: true,
    format: "esm",
    logLevel: "silent",
    metafile: true,
    platform: "node",
    splitting: true,
    treeShaking: false,
    write: false,
    plugins: [
      {
        // Workspace sources are inputs; installed packages are covered by the lockfile.
        // Filter in Go so relative imports never cross the JS plugin IPC boundary.
        name: "workspace-only",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, ({ path: specifier, kind }) =>
            kind === "entry-point" || specifier.startsWith("@opensteer/")
              ? undefined
              : { external: true },
          );
        },
      },
    ],
  });
  const normalize = (file: string) => gitPath(file.replace(/ with \{.*\}$/u, ""));
  const graph = new Map<string, string[]>();
  for (const [rawFile, info] of Object.entries(result.metafile.inputs)) {
    const file = normalize(rawFile);
    if (file.includes("node_modules/")) continue;
    const deps = graph.get(file) ?? [];
    for (const imp of info.imports) {
      if (imp.external) continue;
      const dep = normalize(imp.path);
      if (!dep.includes("node_modules/")) deps.push(dep);
    }
    graph.set(file, deps);
  }
  return graph;
}

// Code that loads a file through createRequire names it only in a string, through a
// saved `require` or inline: `createRequire(import.meta.url)("./x.cjs")`.
const required =
  /(?:\brequire|\bcreateRequire\([^()]*\))\(\s*(["'])(\.{1,2}\/[^"']+)\1\s*,?\s*\)/gu;

/** Repository files `source`, at `file`, loads by a relative path through createRequire. */
export function requiredFiles(file: string, source: string): string[] {
  if (!source.includes("createRequire")) return [];
  return [...source.matchAll(required)].map(([, , specifier]) =>
    gitPath(path.relative(root, path.resolve(root, path.dirname(file), specifier!))),
  );
}

/**
 * Builds the full import graph for all task entry points in one esbuild pass,
 * following relative `createRequire` edges incrementally without reparsing shared modules.
 */
async function buildImportGraph(allEntries: readonly string[]): Promise<Map<string, string[]>> {
  const graph = new Map<string, string[]>();
  const scanned = new Set<string>();
  let frontier = [...new Set(allEntries)];
  while (frontier.length > 0) {
    const partial = await bundledGraph(frontier);
    const next: string[] = [];
    for (const [file, deps] of partial) {
      const existing = graph.get(file);
      if (existing) {
        for (const dep of deps) existing.push(dep);
      } else {
        graph.set(file, [...deps]);
      }
      if (scanned.has(file) || !/\.[cm]?[jt]sx?$/u.test(file)) continue;
      scanned.add(file);
      for (const req of requiredFiles(file, readFileSync(path.join(root, file), "utf8"))) {
        graph.get(file)!.push(req);
        if (!graph.has(req)) next.push(req);
      }
    }
    frontier = [...new Set(next)];
  }
  return graph;
}

function reachable(graph: Map<string, string[]>, entries: readonly string[]): string[] {
  const visited = new Set<string>();
  const stack = [...entries];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const dep of graph.get(file) ?? []) {
      if (!visited.has(dep)) stack.push(dep);
    }
  }
  return [...visited];
}

export async function nativeInputs(): Promise<Record<string, string[]>> {
  const config = configSchema.parse(
    JSON.parse(readFileSync(path.join(root, ".github/scripts/ci-native-mac.json"), "utf8")),
  );
  // The files the next commit holds: tracked ones still on disk and new ones Git does not
  // ignore, so a run before `git add` writes the list CI computes from that commit.
  const tracked = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file && existsSync(path.join(root, file)));
  const trackedSet = new Set(tracked);
  const testFiles = tracked.filter((file) => /\.test\.tsx?$/u.test(file));
  // An entry ending in "/" names the Vitest files `vitest run <directory>/` runs there.
  const testsIn = (entry: string) =>
    entry.endsWith("/")
      ? testFiles.filter(
          (file) =>
            file.startsWith(entry) &&
            !defaultTestExclude.some((glob) => path.matchesGlob(file, glob)),
        )
      : [entry];
  // Vite and tsx compile each module with the tsconfig files above it, and what
  // those extend.
  const extendedCache = new Map<string, string[]>();
  const extended = (tsconfig: string): string[] => {
    const cached = extendedCache.get(tsconfig);
    if (cached) return cached;
    const target = /"extends"\s*:\s*"([^"]+)"/u.exec(
      readFileSync(path.join(root, tsconfig), "utf8"),
    )?.[1];
    const result =
      target?.startsWith(".") &&
      trackedSet.has(path.posix.join(path.posix.dirname(tsconfig), target))
        ? [tsconfig, ...extended(path.posix.join(path.posix.dirname(tsconfig), target))]
        : [tsconfig];
    extendedCache.set(tsconfig, result);
    return result;
  };
  const tsconfigs = (file: string) =>
    path.posix
      .dirname(file)
      .split("/")
      .map((_, index, parts) => path.posix.join(...parts.slice(0, index + 1), "tsconfig.json"))
      .concat("tsconfig.json")
      .filter((candidate) => trackedSet.has(candidate))
      .flatMap(extended);
  const taskWork = config.tasks
    .map(({ task, scripts = [], vitest = [], lane }) => ({
      task,
      entries: [
        ...scripts,
        ...vitest.flatMap(testsIn),
        ...(lane ? darwinOnlyTests : []),
        ...(vitest.length || lane ? ["vitest.config.ts"] : []),
      ],
    }))
    .filter(({ entries }) => entries.length > 0);
  const windows = windowsSchema.parse(
    JSON.parse(readFileSync(path.join(root, ".github/scripts/ci-native-windows.json"), "utf8")),
  );
  const windowsEntries = [
    ...windows.scripts,
    ...windows.vitest,
    ...testFiles.filter((file) => windowsTestInclude.some((glob) => path.matchesGlob(file, glob))),
  ];
  const graph = await buildImportGraph([
    ...taskWork.flatMap(({ entries }) => entries),
    ...windowsEntries,
  ]);
  const closure = (entries: readonly string[]) => {
    const files = new Set<string>();
    const collapse = (file: string) =>
      /^packages\/[^/]+\//u.test(file) ? file.split("/").slice(0, 2).join("/") : file;
    for (const file of reachable(graph, entries)) {
      files.add(collapse(file));
      for (const tsconfig of tsconfigs(file)) files.add(collapse(tsconfig));
    }
    return [...files].sort((left, right) => left.localeCompare(right, "en"));
  };
  const inputs: Record<string, string[]> = {};
  for (const { task, entries } of taskWork) inputs[task] = closure(entries);
  inputs["native-windows"] = closure(windowsEntries);
  return inputs;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: pnpm exec tsx scripts/ci-native-inputs.ts\nRegenerates .github/scripts/ci-native-inputs.json from the native CI task and source dependencies.",
    );
    process.exit(0);
  }
  writeFileSync(nativeInputsPath, JSON.stringify(await nativeInputs(), null, 2) + "\n");
  console.info(`Wrote ${path.relative(root, nativeInputsPath)}`);
}
