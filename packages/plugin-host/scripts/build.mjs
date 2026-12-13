import { build } from "esbuild";
import { createRequire } from "node:module";
import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "..");
const framework = dirname(require.resolve("@opensteer/plugin-framework"));
const fromFramework = createRequire(join(framework, "index.ts"));
const manifest = fromFramework("../package.json");
const effect = fromFramework("effect/package.json");
const conditions = ["workerd", "worker", "browser"];

// Prebundle the public worker entry points together. Splitting preserves singleton
// identity (in particular Effect services) even when two imports use different subpaths.
async function vendor() {
  const paths = new Map();
  for (const key of [
    ".",
    "./runtime",
    "./contract",
    "./entry",
    "./source",
    "./graphql",
    "./skills",
    "./openapi",
    "./desktop",
    "./page",
    "./preview",
  ])
    paths.set("apps" + key.slice(1), join(framework, manifest.exports[key].slice("./src/".length)));
  for (const file of (await readdir(join(framework, "providers"))).sort())
    if (file.endsWith(".ts"))
      paths.set("apps/providers/" + file.slice(0, -3), join(framework, "providers", file));
  for (const key of Object.keys(effect.exports)) {
    if (key.includes("*") || key === "./package.json" || !effect.exports[key]) continue;
    const specifier = "effect" + key.slice(1);
    paths.set(specifier, fromFramework.resolve(specifier));
  }
  // Resolve the wildcard through package exports too, which excludes private subpaths.
  const dist = dirname(fromFramework.resolve("effect"));
  for (const file of (await readdir(dist, { recursive: true })).sort()) {
    if (!file.endsWith(".js")) continue;
    const id = "effect/" + file.slice(0, -3).split(sep).join("/");
    try {
      paths.set(id, fromFramework.resolve(id));
    } catch (error) {
      if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    }
  }
  const entries = Object.fromEntries([...paths.keys()].map((id, i) => [id, `v${i}.js`]));
  const result = await build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries([...paths.values()].map((file, i) => [`v${i}`, file])),
    bundle: true,
    splitting: true,
    format: "esm",
    target: "es2023",
    platform: "browser",
    conditions,
    minify: true,
    external: ["cloudflare:workers", "node:assert"],
    write: false,
    outdir: "vendor",
    metafile: true,
    plugins: [
      {
        name: "plugin-source",
        setup(b) {
          b.onResolve({ filter: /\/internal\/source-files\.ts$/ }, () => ({
            path: "./inventory.js",
            external: true,
          }));
        },
      },
    ],
  });
  const files = Object.fromEntries(
    result.outputFiles.map((file) => [basename(file.path), file.text]),
  );
  const imports = Object.fromEntries(
    Object.entries(result.metafile.outputs).map(([path, output]) => [
      basename(path),
      output.imports.filter((item) => !item.external).map((item) => basename(item.path)),
    ]),
  );
  return { appsVersion: manifest.version, effectVersion: effect.version, entries, files, imports };
}

export async function buildHost(directory = join(root, "dist/worker")) {
  await mkdir(directory, { recursive: true });
  const wasm = join(
    dirname(fileURLToPath(import.meta.resolve("@cloudflare/worker-bundler"))),
    "esbuild.wasm",
  );
  await Promise.all([
    copyFile(wasm, join(directory, "esbuild.wasm")),
    vendor().then((data) => writeFile(join(directory, "vendor.json"), JSON.stringify(data))),
    build({
      absWorkingDir: root,
      entryPoints: ["src/worker/host.ts"],
      outfile: join(directory, "host.js"),
      format: "esm",
      bundle: true,
      platform: "browser",
      target: "es2023",
      conditions,
      external: ["cloudflare:workers", "node:*", "./vendor.json", "./esbuild.wasm"],
      define: { WORKERD_VERSION: JSON.stringify(require("workerd").version) },
      // The installer uses global fetch for its registry's first hop. Bind even that
      // reference to the same public-only service as tarballs and redirects.
      inject: ["src/worker/public-fetch.ts"],
    }),
  ]);
}
// With a directory, writes the three files there: the Host's build and the desktop runtime
// ship them beside the Home's own module.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await buildHost(process.argv[2] === undefined ? undefined : resolve(process.argv[2]));
