import { createRequire } from "node:module";
import { access, cp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: pnpm exec tsx scripts/plugin-engine/stage-container-host.ts HOST_DIR\nStages the deployed Host's runtime. Replaces HOST_DIR/node_modules.",
  );
  process.exit(0);
}

// Imported after the help check, which then needs none of the build.
const [{ stageSharpRuntime }, { stagePluginEngineRuntime }] = await Promise.all([
  import("../../apps/desktop/scripts/build-personal-runtime.js"),
  import("./stage-runtime.js"),
]);
const output = resolve(process.argv[2]!);
if (output === process.cwd() || !process.argv[2])
  throw new Error("A deployed Host directory is required");
const manifest = JSON.parse(await readFile(join(output, "package.json"), "utf8")) as {
  name?: string;
};
if (manifest.name !== "@opensteer/host") throw new Error("Expected a deployed Host package");
await access(join(output, "dist/main.js"));
await access(join(output, "dist/plugin-host/host.js"));
// nodeApp bundles the workspace graph. Only its declared external runtime packages survive.
await rm(join(output, "node_modules"), { recursive: true, force: true });
const modules = "dist/node_modules";
await stagePluginEngineRuntime(join(output, modules), process.platform, process.arch);
if (!["darwin", "linux", "win32"].includes(process.platform))
  throw new Error("Unsupported Host target");
await stageSharpRuntime(
  output,
  process.platform as "darwin" | "linux" | "win32",
  process.arch === "x64" ? "amd64" : "arm64",
  modules,
);
const hostRequire = createRequire(new URL("../../apps/host/package.json", import.meta.url));
const zod = dirname(await realpath(hostRequire.resolve("zod/package.json")));
await cp(zod, join(output, modules, "zod"), {
  recursive: true,
  filter: (source) => !/\.(?:[cm]?ts|map)$/u.test(source) && !source.includes("/src/"),
});
for (const file of await readdir(join(output, "dist")))
  if (file.endsWith(".map")) await rm(join(output, "dist", file));
