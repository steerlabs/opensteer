/** Node-side build for the stateless worker. No host or plugin code runs during a build. */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build, type Loader } from "esbuild";
import npa from "npm-package-arg";
import { entrySource } from "./entry.ts";
import { servedSourceFile } from "./internal/source-rule.ts";
import type { RuntimeOptions } from "./runtime.ts";

type Contents = string | Uint8Array;
export type PluginFiles = Readonly<Record<string, Contents>> | ReadonlyMap<string, Contents>;

export interface BuildPluginOptions {
  readonly runtimeOptions?: RuntimeOptions;
  /** Resolve additional, preinstalled npm dependencies from here. No install runs during a build. */
  readonly resolveDir?: string;
  readonly minify?: boolean;
}

export interface PluginBundle {
  readonly code: string;
  readonly bytes: number;
  /** SHA-256 of the exact module bytes, as lowercase hex. */
  readonly digest: string;
  readonly inputs: readonly string[];
}

const framework = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const manifest = framework("../package.json") as { version: string };
const effect = framework("effect/package.json") as { version: string };
const loaders: Record<string, Loader> = {
  ".ts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".jsx": "jsx",
  ".mjs": "js",
  ".cjs": "js",
  ".json": "json",
  ".md": "text",
  ".sql": "text",
};

function checkPath(name: string) {
  if (
    name.includes("\\") ||
    name.includes("\0") ||
    path.win32.isAbsolute(name) ||
    name.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error(`Invalid plugin source path: ${name}`);
  if (name.split("/").includes("node_modules"))
    throw new Error(`Plugin source cannot contain node_modules: ${name}`);
}

async function readFiles(source: string | PluginFiles) {
  const files = new Map<string, Contents>();
  if (typeof source === "string") {
    const visit = async (directory: string, prefix: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const name = prefix + entry.name;
        checkPath(name);
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await visit(file, name + "/");
        else if (entry.isFile()) files.set(name, await readFile(file));
        else throw new Error(`Expected a regular plugin file: ${name}`);
      }
    };
    await visit(source, "");
  } else {
    for (const [name, contents] of source instanceof Map ? source : Object.entries(source)) {
      checkPath(name);
      files.set(name, contents);
    }
  }
  if (!files.has("index.ts")) throw new Error("Plugin source must include index.ts");
  return files;
}

const text = (contents: Contents) =>
  typeof contents === "string" ? contents : new TextDecoder().decode(contents);

function dependencies(contents: Contents | undefined) {
  const declared = new Set<string>();
  if (contents === undefined) return declared;
  const pkg: unknown = JSON.parse(text(contents));
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg))
    throw new Error("Invalid package.json");
  for (const [field, deps] of Object.entries(pkg)) {
    if (
      !["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].includes(
        field,
      )
    )
      continue;
    if (!deps || typeof deps !== "object" || Array.isArray(deps))
      throw new Error(`Invalid package.json ${field}`);
    for (const [name, spec] of Object.entries(deps)) {
      const parsed = typeof spec === "string" && spec.trim() ? npa.resolve(name, spec) : undefined;
      if (!parsed || !["version", "range", "tag"].includes(parsed.type))
        throw new Error(`Expected an npm version, range or tag for ${name} in ${field}`);
      if (field !== "devDependencies") declared.add(name);
    }
  }
  return declared;
}

function relativeFile(files: ReadonlyMap<string, Contents>, importer: string, id: string) {
  const name = path.posix.join(path.posix.dirname(importer), id);
  checkPath(name);
  const base = name.replace(/\.js$/u, "");
  const found = [
    name,
    base + ".ts",
    base + ".tsx",
    name + ".js",
    name + ".json",
    name + "/index.ts",
    name + "/index.tsx",
    name + "/index.js",
  ].find((file) => files.has(file));
  if (!found) throw new Error(`Cannot resolve ${id} from ${importer}`);
  return found;
}

/** Bundle a directory or a map of root-relative POSIX paths using the same virtual source tree. */
export async function buildPlugin(
  source: string | PluginFiles,
  options: BuildPluginOptions = {},
): Promise<PluginBundle> {
  const files = await readFiles(source);
  const names = [...files.keys()].sort();
  const inputs = new Set<string>();
  const declared = dependencies(files.get("package.json"));
  const entry = entrySource({
    migrations: names
      .filter((name) => name.startsWith("migrations/"))
      .map((name) => name.slice("migrations/".length)),
    appsVersion: manifest.version,
    effectVersion: effect.version,
    runtimeOptions: { ...options.runtimeOptions },
  });

  const result = await build({
    absWorkingDir: root,
    entryPoints: ["opensteer-entry.ts"],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2023",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:workers"],
    loader: loaders,
    minify: options.minify ?? true,
    metafile: true,
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "opensteer-plugin",
        setup(builder) {
          builder.onResolve({ filter: /^apps(\/.*)?$/ }, ({ path: id }) => ({
            path: framework.resolve("@opensteer/plugin-framework" + id.slice("apps".length)),
          }));
          builder.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === "entry-point") return { namespace: "wrapper", path: args.path };
            if (args.namespace !== "wrapper" && args.namespace !== "plugin") return;
            if (args.path.startsWith("./") || args.path.startsWith("../"))
              return { namespace: "plugin", path: relativeFile(files, args.importer, args.path) };
            if (args.path === "cloudflare:workers") return { path: args.path, external: true };
            checkPath(args.path);
            const name = args.path
              .split("/")
              .slice(0, args.path.startsWith("@") ? 2 : 1)
              .join("/");
            if (name === "effect")
              return builder.resolve(args.path, { kind: args.kind, resolveDir: root });
            if (!declared.has(name)) throw new Error(`Undeclared plugin dependency: ${name}`);
            return builder.resolve(args.path, {
              kind: args.kind,
              resolveDir: options.resolveDir ? path.resolve(options.resolveDir) : root,
            });
          });
          builder.onLoad({ filter: /.*/, namespace: "wrapper" }, () => ({
            contents: entry,
            loader: "ts",
          }));
          builder.onLoad({ filter: /.*/, namespace: "plugin" }, ({ path: name }) => ({
            contents: files.get(name)!,
            loader: loaders[path.posix.extname(name)] ?? "js",
          }));
          // Include the plugin's runtime text inventory only when it imports apps/source.
          builder.onLoad({ filter: /source-files\.ts$/ }, (args) => {
            if (args.path !== path.join(root, "src/internal/source-files.ts")) return;
            const inventory = Object.fromEntries(
              names.filter(servedSourceFile).map((name) => {
                inputs.add(name);
                return [name, text(files.get(name)!)];
              }),
            );
            return {
              contents: `export const sourceFiles = ${JSON.stringify(inventory)};`,
              loader: "js",
            };
          });
        },
      },
    ],
  });
  const [output] = result.outputFiles;
  if (!output || result.outputFiles.length !== 1)
    throw new Error("Expected a single worker module");
  for (const name of Object.keys(result.metafile.inputs)) {
    inputs.add(name.replace(/^(plugin|wrapper):/u, ""));
  }
  return {
    code: output.text,
    bytes: output.contents.byteLength,
    digest: createHash("sha256").update(output.contents).digest("hex"),
    inputs: [...inputs].sort(),
  };
}
