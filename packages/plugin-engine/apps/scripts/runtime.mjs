/**
 * The framework as a Host carries it: `runtime.json`, ready to link. `build:runtime` makes it alone,
 * for the package build beside it spends most of its time on declarations no Host reads.
 */
import { build } from "esbuild";
import { frameworkProtocol } from "../src/contracts/protocol-version.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const packages = resolve(root, "..");
// `build.mjs --check` proves the package, declarations and all, and leaves nothing behind.
const check = process.argv.includes("--check");
export const out = check ? mkdtempSync(join(tmpdir(), "apps-package-")) : join(root, "dist");
if (check) process.on("exit", () => rmSync(out, { recursive: true, force: true }));
export const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
export const entries = Object.fromEntries(
  Object.entries(manifest.exports)
    .filter(([key]) => !key.endsWith(".json"))
    .map(([key, source]) => [key === "." ? "index" : key.slice(2), join(root, source)]),
);

/**
 * The output files `names` load, directly or through a chunk. esbuild emits a chunk for every
 * dynamic import it finds, even when tree shaking removed the only code that loads it: Effect's
 * HTTP API modules load their Scalar and Swagger pages that way, 5 MB no entry here reaches.
 */
export const loaded = (metafile, names, directory) => {
  const outputs = new Map(
    Object.entries(metafile.outputs).map(([file, output]) => [resolve(file), output]),
  );
  const kept = new Set();
  const visit = (file) => {
    const output = outputs.get(file);
    if (output === undefined || kept.has(file)) return;
    kept.add(file);
    for (const imported of output.imports) if (!imported.external) visit(resolve(imported.path));
  };
  for (const name of names) visit(join(directory, `${name}.js`));
  return { kept, emitted: [...outputs.keys()] };
};

// Worker hosts retain these ready-to-link modules with each app version. They
// include runtime dependencies and do not execute npm package scripts.
const snapshotDirectory = join(out, ".framework");
const moduleName = (file) =>
  `node_modules/apps/${relative(snapshotDirectory, file.path).split("\\").join("/")}`;
export const snapshot = async (names, external, sourcemap = false) => {
  const result = await build({
    entryPoints: Object.fromEntries(names.map((name) => [name, entries[name]])),
    outdir: snapshotDirectory,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
    external,
    metafile: true,
    ...(sourcemap ? { sourcemap: "external", sourcesContent: false } : {}),
  });
  const { kept } = loaded(result.metafile, names, snapshotDirectory);
  return result.outputFiles.filter((file) => kept.has(file.path.replace(/\.map$/, "")));
};
export const serverEntries = [
  "index",
  "host",
  "storage/facet",
  "contracts",
  "mcp",
  "graphql",
  "openapi",
  "skills",
  "skills/effect",
  "operations/approval",
];
/** Writes `runtime.json` and answers its server modules. */
export async function writeRuntime() {
  await mkdir(out, { recursive: true });
  const server = Object.fromEntries(
    (await snapshot(serverEntries, [])).map((file) => [moduleName(file), file.text]),
  );
  await writeFile(
    join(out, "runtime.json"),
    JSON.stringify({
      protocol: frameworkProtocol,
      version: manifest.version,
      server,
      browser: Object.fromEntries(
        (await snapshot(["index", "client", "effect", "react"], ["react", "react/*"])).map(
          (file) => [moduleName(file), file.text],
        ),
      ),
    }),
  );
  return server;
}

if (import.meta.main) await writeRuntime();
