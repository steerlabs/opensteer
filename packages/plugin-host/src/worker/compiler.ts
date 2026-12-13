import { createApp, InMemoryFileSystem, installDependencies } from "@cloudflare/worker-bundler";
import { entrySource } from "@opensteer/plugin-framework/entry";
import type { AppEntrypoint } from "@opensteer/plugin-framework/contract";
import { servedSourceFile } from "../../../plugin-framework/src/internal/source-rule.ts";
import { runBuild } from "./compile-slot.ts";
import { leaveCode } from "./residency.ts";
import type { Plugin } from "esbuild";
import satisfies from "semver/functions/satisfies.js";
import validRange from "semver/ranges/valid.js";
import { z } from "zod";
import { compile, description, limits, type Compile, type Compiled } from "../protocol.ts";
import { compatibilityDate, type Env } from "./env.ts";
import { boundedJson } from "./report.ts";
import vendorText from "./vendor.json";

const vendor: {
  appsVersion: string;
  effectVersion: string;
  entries: Record<string, string>;
  files: Record<string, string>;
  imports: Record<string, string[]>;
} = JSON.parse(vendorText);
const entry = "__plugin_entry.ts";
const encoder = new TextEncoder();
const { sourceBytes: sourceLimit, bundleBytes: codeLimit } = limits;
const manifest = z.array(
  z.object({ id: z.int().positive(), file: z.string(), digest: z.string().length(64) }),
);
export type Migration = z.infer<typeof manifest>[number];
// Store the exact modules linked at publish time. A later framework update must
// not change an installed build or require the old vendor file to remain on disk.
export const archive = z.object({
  modules: z.record(z.string(), z.string()),
  migrations: manifest,
});

export async function digest(text: string) {
  const buffer = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(buffer), (n) => n.toString(16).padStart(2, "0")).join("");
}

function sources(input: Compile) {
  const files: Record<string, string> = Object.create(null);
  const binary = new Map<string, Uint8Array>();
  const names = Object.keys(input.files).sort();
  if (names.length > 500) throw new Error("Plugin source may contain at most 500 files.");
  let bytes = 0;
  for (const path of names) {
    const parts = path.split("/");
    if (parts.includes("node_modules"))
      throw new Error("Plugin source cannot contain node_modules.");
    if (parts[0] === "ui")
      throw new Error(
        "Pages of new-format plugins are not supported yet; publish a pages part beside it.",
      );
    if (
      path === entry ||
      path.includes("\\") ||
      path.includes("\0") ||
      /^[a-z]:/iu.test(path) ||
      parts.some((part) => !part || part === "." || part === "..")
    )
      throw new Error("Invalid plugin source path: " + path);
    const contents = input.files[path]!;
    const data =
      typeof contents === "string"
        ? encoder.encode(contents)
        : Uint8Array.from(atob(contents.content), (c) => c.charCodeAt(0));
    bytes += data.byteLength;
    if (bytes > sourceLimit) throw new Error("Plugin source exceeds 20 MiB.");
    if (typeof contents !== "string" && path.startsWith("public/")) {
      binary.set(path, data);
      files[path] = "";
    } else {
      try {
        files[path] =
          typeof contents === "string"
            ? contents
            : new TextDecoder("utf-8", { fatal: true }).decode(data);
        if (!files[path]!.isWellFormed()) throw new Error();
      } catch {
        throw new Error(path + " must be UTF-8. Binary files belong under public/.");
      }
    }
  }
  if (!Object.hasOwn(files, "index.ts")) throw new Error("Plugin source must include index.ts.");
  const pkg = JSON.stringify(input.packageJson);
  if (!Object.hasOwn(files, "package.json") && bytes + encoder.encode(pkg).length > sourceLimit)
    throw new Error("Plugin source exceeds 20 MiB.");
  const manifest = files["package.json"];
  if (manifest !== undefined) {
    const declared = compile.shape.packageJson.parse(JSON.parse(manifest));
    dependencies(declared);
    for (const group of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ] as const) {
      const actual = declared[group] ?? {};
      const supplied = input.packageJson[group] ?? {};
      if (
        Object.keys(actual).length !== Object.keys(supplied).length ||
        Object.keys(actual).some((key) => actual[key] !== supplied[key])
      )
        throw new Error("Dependency declarations do not match package.json.");
    }
  } else files["package.json"] = pkg;
  return { files, binary };
}

async function migrationFiles(files: Record<string, string>) {
  const entries: Migration[] = [];
  for (const [path, text] of Object.entries(files)) {
    if (!path.startsWith("migrations/")) continue;
    const file = path.slice("migrations/".length);
    const match = /^(\d+)_[\w-]+\.(?:sql|ts)$/u.exec(file);
    if (!match) throw new Error("Invalid migration name: " + file);
    const id = Number(match[1]);
    if (!Number.isSafeInteger(id) || id < 1 || entries.some((item) => item.id === id))
      throw new Error("Invalid or duplicate migration number: " + file);
    entries.push({ id, file, digest: await digest(text) });
  }
  return entries;
}

function dependencies(pkg: Compile["packageJson"]) {
  const install: Record<string, string> = Object.create(null);
  const warnings: string[] = [];
  for (const group of [
    pkg.dependencies,
    pkg.devDependencies,
    pkg.peerDependencies,
    pkg.optionalDependencies,
  ]) {
    for (const [name, spec] of Object.entries(group ?? {})) {
      if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/u.test(name))
        throw new Error("Invalid npm package name: " + name);
      const pinned = /^https:\/\/[^#]+#(?:sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/u.test(spec);
      const registry =
        /^[a-z][\w.-]*$/iu.test(spec) ||
        (!!spec.trim() && !/[:/\\]/u.test(spec) && validRange(spec) !== null);
      if (!registry && !pinned)
        throw new Error(
          `Expected an npm version, range, tag or HTTPS tarball with integrity for ${name}.`,
        );
      if (name === "apps" || name === "effect") {
        const version = name === "apps" ? vendor.appsVersion : vendor.effectVersion;
        if (!satisfies(version, spec))
          warnings.push(`This host supplies ${name} ${version}, outside the requested ${spec}.`);
      } else if (group !== pkg.devDependencies) install[name] ??= spec;
    }
  }
  return { install, warnings };
}

function pluginFiles(
  fs: InMemoryFileSystem,
  imports: Set<string>,
  binary: Map<string, Uint8Array>,
): Plugin {
  return {
    name: "plugin-files",
    setup(b) {
      b.initialOptions.logLevel = "silent";
      b.onResolve({ filter: /^(apps|effect)(\/.*)?$/ }, (args) => {
        const file = vendor.entries[args.path];
        if (!file) return { errors: [{ text: "Unknown framework import " + args.path }] };
        imports.add(file);
        return { path: "./" + file, external: true };
      });
      b.onLoad({ filter: /.*/, namespace: "virtual" }, (args) => {
        if (args.path.startsWith("node_modules/")) return undefined;
        const data = binary.get(args.path);
        if (data) return { contents: data, loader: "binary" };
        if (
          !/\.(json|css)$/u.test(args.path) &&
          encoder.encode(fs.read(args.path) ?? "").length > 2_000_000
        )
          return { errors: [{ text: args.path + " is over the 2 MB compiled-file limit." }] };
        return undefined;
      });
    },
  };
}

// A fresh worker has neither a database bridge nor capability bindings. Explicitly
// null outbound also denies fetch during module evaluation and Layer construction.
/**
 * The plugin's description of itself, from a fresh isolate. Plugin code that does not answer
 * by `signal` (its top level or `describe()` waiting forever) has its isolate aborted, and is
 * left to run on without network until the process exits (`leaveCode`).
 */
export async function describe(
  loader: WorkerLoader,
  modules: Record<string, string>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const code = loader.load({
    compatibilityDate,
    mainModule: "describe.js",
    modules: {
      ...modules,
      "describe.js": `export { default } from "./app.js";
        import { WorkerEntrypoint, abortIsolate } from "cloudflare:workers";
        export class Retire extends WorkerEntrypoint {
          retire() { abortIsolate("The plugin did not describe itself in time"); }
        }`,
    },
    globalOutbound: null,
  });
  const expired = Promise.withResolvers<never>();
  const expire = () => {
    leaveCode();
    expired.reject(new Error("The plugin did not describe itself in time."));
    const retiring = code.getEntrypoint("Retire") as unknown as { retire(): Promise<void> };
    void retiring.retire().catch(() => {});
  };
  signal.addEventListener("abort", expire, { once: true });
  let raw: unknown;
  try {
    raw = await Promise.race([
      (code.getEntrypoint() as unknown as AppEntrypoint).describe(),
      expired.promise,
    ]);
  } finally {
    signal.removeEventListener("abort", expire);
  }
  boundedJson(raw, 1024 * 1024);
  const parsed = description.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      "Invalid plugin description at " +
        parsed.error.issues[0]?.path.join(".") +
        ". Providers must declare non-empty hosts.",
    );
  const value = parsed.data;
  if (value.appsVersion !== vendor.appsVersion || value.effectVersion !== vendor.effectVersion)
    throw new Error("Plugin framework version mismatch.");
  const slots = new Set<string>();
  for (const account of value.accounts) {
    if (slots.has(account.name)) throw new Error("Duplicate account slot: " + account.name);
    slots.add(account.name);
  }
  if (
    value.startFailure?.reason === "start-failed" &&
    value.startFailure.message.includes("AppExportMissing")
  )
    throw new Error(value.startFailure.message);
  return value;
}

async function build(env: Env, input: Compile, signal: AbortSignal): Promise<Compiled> {
  const { files, binary } = sources(input);
  const migrations = await migrationFiles(files);
  const { install, warnings } = dependencies(input.packageJson);
  const fs = new InMemoryFileSystem({
    "package.json": JSON.stringify({ dependencies: install }),
    "node_modules/apps/package.json": JSON.stringify({ name: "apps", version: vendor.appsVersion }),
    "node_modules/effect/package.json": JSON.stringify({
      name: "effect",
      version: vendor.effectVersion,
    }),
  });
  if (Object.keys(install).length) {
    const installed = await installDependencies(fs, {
      registry: env.NPM_REGISTRY.replace(/\/$/u, "") || "https://registry.npmjs.org",
      publicFetch: (url, init) =>
        env.PUBLIC_FETCH.fetch(url, {
          ...init,
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        }),
    });
    signal.throwIfAborted();
    if (installed.warnings.length) throw new Error(installed.warnings.join("\n"));
  }
  const imports = new Set<string>();
  for (const [path, text] of Object.entries(files)) fs.write(path, text);
  fs.write(
    entry,
    entrySource({
      appsVersion: vendor.appsVersion,
      effectVersion: vendor.effectVersion,
      migrations: migrations.map((m) => m.file),
    }),
  );
  const built = await createApp({
    files: fs,
    installDependencies: false,
    server: entry,
    conditions: ["workerd", "worker", "browser"],
    loader: { ".md": "text", ".sql": "text" },
    target: "es2023",
    minify: true,
    __dangerouslyUseEsBuildPluginsDoNotUseOrYouWillBeFired: [pluginFiles(fs, imports, binary)],
  });
  signal.throwIfAborted();
  const module = built.modules[built.mainModule];
  if (typeof module !== "string" || Object.keys(built.modules).length !== 1)
    throw new Error("Expected a single plugin module.");
  // Keep the framework out of the in-worker TypeScript compile. The build
  // script has already bundled its public entry points and their shared chunks.
  const modules: Record<string, string> = { "app.js": module };
  for (const file of imports)
    for (const dependency of vendor.imports[file]!) imports.add(dependency);
  for (const file of [...imports].sort()) modules[file] = vendor.files[file]!;
  if (imports.has(vendor.entries["apps/source"]!)) {
    const served = Object.fromEntries(
      Object.entries(files).filter(([path]) => !binary.has(path) && servedSourceFile(path)),
    );
    modules["inventory.js"] = "export const sourceFiles=" + JSON.stringify(served) + ";";
  }
  const bundle = JSON.stringify({ modules, migrations });
  const bytes = encoder.encode(bundle).length;
  if (bytes > codeLimit) throw new Error("Plugin bundle exceeds 64 MiB.");
  const described = await describe(env.LOADER, modules, signal);
  return {
    ok: true,
    bundle,
    bytes,
    digest: await digest(bundle),
    description: described,
    warnings: [...warnings, ...(built.warnings ?? [])],
  };
}

export function compilePlugin(env: Env, request: Request, ctx: ExecutionContext) {
  return runBuild(
    async (signal) => {
      const input = compile.parse(await request.json());
      signal.throwIfAborted();
      return build(env, input, AbortSignal.any([signal, request.signal]));
    },
    (work) => ctx.waitUntil(work),
  );
}
