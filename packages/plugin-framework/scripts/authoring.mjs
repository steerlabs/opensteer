// The Runner ships an offline Node kit beside the plugins skill. Keep the
// published manifest independent of this computer and its package manager.
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const manifest = require("../package.json");
const output = resolve(root, "../../apps/runner/agent-skills/skills/plugins/framework");
const archive = `apps-${manifest.version}.tgz`;
const stage = await mkdtemp(join(tmpdir(), "plugin-kit-"));
const modules = join(stage, "node_modules");
const apps = join(modules, "apps");

try {
  const entries = {
    ".": "index",
    "./testing": "testing",
    "./source": "source",
    "./openapi": "openapi",
    "./graphql": "graphql/index",
    "./skills": "skills/index",
  };
  for (const file of await readdir(join(root, "src/providers"))) {
    if (file.endsWith(".ts"))
      entries["./providers/" + basename(file, ".ts")] = "providers/" + basename(file, ".ts");
  }
  await mkdir(apps, { recursive: true });
  await writeFile(
    join(apps, "package.json"),
    JSON.stringify({
      name: "apps",
      version: manifest.version,
      type: "module",
      exports: Object.fromEntries(
        Object.entries(entries).map(([key, file]) => [
          key,
          { types: "./" + file + ".d.ts", default: "./" + file + ".js" },
        ]),
      ),
    }),
  );
  // Share the framework's module state between the app and its test host.
  await build({
    absWorkingDir: root,
    entryPoints: Object.values(entries).map((file) => "src/" + file + ".ts"),
    outbase: "src",
    outdir: apps,
    bundle: true,
    splitting: true,
    format: "esm",
    target: "node24",
    platform: "node",
    external: ["effect"],
    minify: true,
    legalComments: "external",
    banner: {
      js: 'import {createRequire as __createRequire} from "node:module";const require=__createRequire(import.meta.url);',
    },
  });
  const tsc = require.resolve("typescript-5/lib/tsc.js");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.authoring.json", "--outDir", apps], {
    cwd: root,
    stdio: "inherit",
  });
  const effect = dirname(require.resolve("effect/package.json"));
  const node = dirname(await realpath(require.resolve("@types/node/package.json")));
  const undici = dirname(
    createRequire(join(node, "package.json")).resolve("undici-types/package.json"),
  );
  const compiler = resolve(dirname(tsc), "..");
  // Include just the portable compiler and library declarations. Node runs
  // the tests directly, with no installation step and no registry access.
  for (const [source, name] of [
    [effect, "effect"],
    [node, "@types/node"],
    [undici, "undici-types"],
    [compiler, "typescript"],
  ]) {
    await cp(source, join(modules, name), {
      recursive: true,
      filter: (path) => {
        const file = basename(path);
        return (
          path === source ||
          (!file.includes(".") && !["src", "node_modules"].includes(file)) ||
          file === "package.json" ||
          file.startsWith("LICENSE") ||
          file.endsWith(".d.ts") ||
          (source === effect ? file.endsWith(".js") : /^_?tsc\.js$/u.test(file))
        );
      },
    });
  }
  await mkdir(output, { recursive: true });
  const temp = join(output, archive + "." + process.pid);
  try {
    execFileSync("tar", ["-czf", temp, "-C", stage, "node_modules"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    await rename(temp, join(output, archive));
  } finally {
    await rm(temp, { force: true });
  }
  for (const file of await readdir(output))
    if (file.startsWith("apps-") && file.endsWith(".tgz") && file !== archive)
      await rm(join(output, file));
} finally {
  await rm(stage, { recursive: true, force: true });
}
