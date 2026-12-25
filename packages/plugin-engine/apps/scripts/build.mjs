/** Stage a standalone npm package. Workspace dependencies are included in its JS and declarations. */
import { build } from "esbuild";
import ts from "typescript-5";
import { writeFrameworkReference } from "./reference.mjs";
import {
  entries,
  loaded,
  manifest,
  out,
  packages,
  root,
  serverEntries,
  snapshot,
  writeRuntime,
} from "./runtime.mjs";
import { readFile, writeFile, mkdir, rm, readdir, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// TypeScript reports source file names with POSIX separators on every platform.
const packagesPrefix = packages.split("\\").join("/") + "/";
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

// Keep a single shared Effect instance across entry points. Optional protocols
// remain external so importing the root never requires their peer packages.
const packaged = await build({
  entryPoints: entries,
  outdir: join(out, "js"),
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  mainFields: ["module", "main"],
  conditions: ["module"],
  external: ["node:*", ...Object.keys(manifest.peerDependencies)],
  metafile: true,
});
{
  const { kept, emitted } = loaded(packaged.metafile, Object.keys(entries), join(out, "js"));
  for (const file of emitted) if (!kept.has(file)) await rm(file);
}

const compilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  skipLibCheck: true,
  declaration: true,
  emitDeclarationOnly: true,
  allowImportingTsExtensions: true,
  rootDir: packages,
  outDir: join(out, "types"),
};
const graph = ts.createProgram(Object.values(entries), compilerOptions);
const program = ts.createProgram(
  graph
    .getSourceFiles()
    .filter(
      (file) =>
        !file.isDeclarationFile &&
        file.fileName.startsWith(packagesPrefix) &&
        !file.fileName.includes("/node_modules/"),
    )
    .map((file) => file.fileName),
  compilerOptions,
);
const emitted = program.emit();
const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics];
if (diagnostics.length > 0) {
  throw new Error(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: () => root,
      getCanonicalFileName: (file) => file,
      getNewLine: () => "\n",
    }),
  );
}

await writeFrameworkReference();

// Internal package declarations travel with apps; consumers never need private
// workspace packages. Relative .js specifiers work with NodeNext and bundlers.
async function declarations(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) {
      await declarations(file);
      continue;
    }
    const content = await readFile(file, "utf8");
    const specifiers = [
      ...content.matchAll(/(?:from\s*|import\s*\(\s*)["'](@opensteer\/plugin-engine-[^"']+)["']/g),
    ];
    let rewritten = content;
    for (const [, specifier] of specifiers) {
      const source = await realpath(fileURLToPath(import.meta.resolve(specifier)));
      if (!source.startsWith(packages + sep))
        throw new Error(`Unbundled declaration: ${specifier}`);
      const target = join(out, "types", relative(packages, source)).replace(/\.ts$/, ".js");
      let local = relative(dirname(file), target).split("\\").join("/");
      if (!local.startsWith(".")) local = "./" + local;
      rewritten = rewritten.replaceAll(`"${specifier}"`, JSON.stringify(local));
    }
    rewritten = rewritten.replace(
      /((?:from\s*|import\s*\(\s*)["'][.][^"']*)\.ts(["'])/g,
      "$1.js$2",
    );
    await writeFile(file, rewritten);
  }
}
await declarations(join(out, "types"));

const server = await writeRuntime();

// E2E coverage of app Workers maps these modules to their sources (see
// e2e/coverage.ts), through `runtime.json.map`, which the package does not
// include. A source map changes esbuild's chunk hashes, so a second build makes
// the maps and each one goes to the module whose code matches apart from chunk
// names, which keep their length.
const chunkNames = (text) => text.replace(/-[A-Z0-9]{8}\.js/g, ".js");
const byCode = new Map(Object.entries(server).map(([name, text]) => [chunkNames(text), name]));
const mapped = await snapshot(serverEntries, [], true);
const maps = {};
for (const file of mapped) {
  if (!file.path.endsWith(".map")) continue;
  const code = mapped.find((output) => `${output.path}.map` === file.path);
  const name = code === undefined ? undefined : byCode.get(chunkNames(code.text));
  if (name !== undefined)
    maps[name] = {
      ...JSON.parse(file.text),
      // Source paths resolve from the map's directory, which is this file's.
      sourceRoot: `${relative(out, dirname(file.path)).split("\\").join("/")}/`,
    };
}
await writeFile(join(out, "runtime.json.map"), JSON.stringify(maps));

const exports = Object.fromEntries(
  Object.entries(manifest.exports)
    .filter(([key]) => !key.endsWith(".json"))
    .map(([key, source]) => [
      key,
      {
        types: `./types/apps/${source.slice(2).replace(/\.ts$/, ".d.ts")}`,
        import: `./js/${key === "." ? "index" : key.slice(2)}.js`,
      },
    ]),
);
await writeFile(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      type: "module",
      sideEffects: false,
      exports: {
        ...exports,
        "./package.json": "./package.json",
        "./runtime.json": "./runtime.json",
        "./framework-reference.json": "./framework-reference.json",
      },
      files: ["js", "types", "runtime.json", "framework-reference.json"],
      dependencies: {
        effect: manifest.dependencies.effect,
        "@cloudflare/workers-types": manifest.devDependencies["@cloudflare/workers-types"],
      },
      peerDependencies: manifest.peerDependencies,
      peerDependenciesMeta: manifest.peerDependenciesMeta,
    },
    null,
    2,
  ) + "\n",
);
console.log(`Built ${manifest.name}@${manifest.version} in ${out}`);
