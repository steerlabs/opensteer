import { setFileMode } from "@opensteer/shared/privateFiles";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { personalWebBuildId } from "@opensteer/protocol";
import { writeWebDistributionManifest } from "../../../scripts/write-web-distribution-manifest.mjs";
import {
  stageDataTree,
  pluginBridgeArtifacts,
  pluginHostArtifacts,
  stageNativeFsHelper,
  stageNodeService,
  stagePluginRuntime,
} from "./build-personal-runtime.js";
import { personalRuntimeLayout } from "./personal-runtime-layout.js";
import { hostProcessEntries } from "../../host/src/process-entries.js";
import {
  readPersonalRuntimeRelease,
  PersonalRuntimeReleaseManifestSchema,
} from "../src/releases/personal-runtime-release.js";

// Reuse validated native distributions, but never an older Host/Runner implementation.
const source = path.resolve(z.string().min(1).parse(process.argv[2]));
const destination = path.resolve(z.string().min(1).parse(process.argv[3]));
assert.notEqual(source, destination);
const repository = path.resolve(import.meta.dirname, "../../..");
await readPersonalRuntimeRelease(path.join(source, "personal-runtime"));
await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
const release = path.join(destination, "personal-runtime");
const manifestPath = path.join(release, "release.json");
const manifest = PersonalRuntimeReleaseManifestSchema.parse(
  JSON.parse(await readFile(manifestPath, "utf8")),
);
const version = z
  .object({ version: z.string().min(1) })
  .parse(JSON.parse(await readFile(path.join(repository, "package.json"), "utf8"))).version;
manifest.hostVersion = version;
manifest.runnerVersion = version;
manifest.assets.webDistribution.hostVersion = version;
const rebuilt: string[] = [];
const web = path.join(release, "web");
await rm(web, { recursive: true, force: true });
await promisify(execFile)(
  "pnpm",
  ["--filter", "@opensteer/web", "exec", "vite", "build", "--outDir", web],
  { cwd: repository, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
);
await writeWebDistributionManifest({
  directory: web,
  buildId: personalWebBuildId,
  hostVersion: manifest.hostVersion,
});
manifest.files = manifest.files.filter((file) => !file.path.startsWith("web/"));
for (const entry of await readdir(web, { recursive: true, withFileTypes: true })) {
  assert(!entry.isSymbolicLink(), "Bundled web content must not contain symlinks");
  if (!entry.isFile()) continue;
  const absolute = path.join(entry.parentPath, entry.name);
  const relative = path.relative(release, absolute).split(path.sep).join("/");
  manifest.files.push({
    mode: "data",
    path: relative,
    sha256: createHash("sha256")
      .update(await readFile(absolute))
      .digest("hex"),
  });
  await setFileMode(absolute, 0o444);
  rebuilt.push(relative);
}
const upsertArtifact = async (artifact: {
  readonly mode: "code" | "data" | "executable";
  readonly path: string;
}) => {
  const absolute = path.join(release, ...artifact.path.split("/"));
  const sha256 = createHash("sha256")
    .update(await readFile(absolute))
    .digest("hex");
  await setFileMode(absolute, artifact.mode === "executable" ? 0o555 : 0o444);
  manifest.files = manifest.files.filter((entry) => entry.path !== artifact.path);
  manifest.files.push({ mode: artifact.mode, path: artifact.path, sha256 });
  rebuilt.push(artifact.path);
};

const hostWorkers = Object.fromEntries(
  Object.entries({ ...hostProcessEntries.workers, ...hostProcessEntries.processes }).map(
    ([worker, entry]) => [worker, path.join(repository, "apps/host", entry)],
  ),
);

for (const service of ["host", "runner", "channel-runtime", "browser-harness"] as const) {
  const script = `services/${service}.mjs`;
  const launcher =
    service === "browser-harness"
      ? manifest.entrypoints.browserHarness
      : service === "channel-runtime"
        ? manifest.entrypoints.channelRuntime
        : manifest.entrypoints[service];
  for (const name of [script, launcher]) await setFileMode(path.join(release, name), 0o700);
  if (service === "host") {
    for (const worker of Object.keys(hostWorkers))
      await rm(path.join(release, "services", `${worker}.mjs`), { force: true });
  }
  const artifacts = await stageNodeService(
    release,
    service,
    path.join(
      repository,
      service === "browser-harness"
        ? "apps/runner/browser-harness/browser-harness.mjs"
        : service === "host"
          ? path.join("apps/host", hostProcessEntries.main)
          : `apps/${service}/src/main.ts`,
    ),
    { script, launcher },
    service === "host" ? hostWorkers : {},
  );
  for (const artifact of artifacts) await upsertArtifact(artifact);
}

// Rebuild the native filesystem helper so an older native seed matches the
// Host/Runner protocol version (1.7.0 after d29ab2922).
const nativeFsHelperPath = path.join(
  release,
  ...`${personalRuntimeLayout.nativeFsHelper}${manifest.operatingSystem === "win32" ? ".exe" : ""}`.split(
    "/",
  ),
);
await rm(nativeFsHelperPath, { force: true });
await upsertArtifact(
  await stageNativeFsHelper(release, manifest.operatingSystem, manifest.architecture),
);

// Stage the plugin runtime externals (`ws`, `workerd`, `typescript-5`, `@alchemy.run/cloudflare-runtime`)
// and the Host's plugin framework bridge so an older native seed can boot the current Host.
const pluginModuleRoots = ["workerd", "@cloudflare", "typescript-5", "ws", "@alchemy.run"];
for (const pkg of pluginModuleRoots) {
  const prefix = `${personalRuntimeLayout.serviceModules}/${pkg}`;
  await rm(path.join(release, ...prefix.split("/")), { recursive: true, force: true });
  manifest.files = manifest.files.filter(
    (file) => file.path !== prefix && !file.path.startsWith(`${prefix}/`),
  );
}
for (const artifact of await stagePluginRuntime(
  release,
  manifest.operatingSystem,
  manifest.architecture,
)) {
  await upsertArtifact(artifact);
}
const pluginBridgePath = path.join(release, ...personalRuntimeLayout.pluginBridge.split("/"));
await rm(pluginBridgePath, { force: true });
await rm(`${pluginBridgePath}.modules`, { recursive: true, force: true });
manifest.files = manifest.files.filter(
  (file) => !file.path.startsWith(`${personalRuntimeLayout.pluginBridge}.modules/`),
);
await promisify(execFile)("pnpm", ["--filter", "apps", "build"], {
  cwd: repository,
  timeout: 120_000,
  maxBuffer: 8 * 1024 * 1024,
});
await promisify(execFile)(
  "pnpm",
  ["exec", "tsx", "scripts/plugin-engine/prepare-host.ts", pluginBridgePath],
  { cwd: repository, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
);
await rm(`${pluginBridgePath}.map`, { force: true });
for (const artifact of await pluginBridgeArtifacts(release)) await upsertArtifact(artifact);
const pluginHostPath = path.join(release, ...personalRuntimeLayout.pluginHost.split("/"));
await rm(pluginHostPath, { recursive: true, force: true });
await promisify(execFile)(
  process.execPath,
  ["packages/plugin-host/scripts/build.mjs", pluginHostPath],
  { cwd: repository, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
);
for (const artifact of pluginHostArtifacts) await upsertArtifact(artifact);
// Agents read the shipped skills from the release, so a seed's copy would test old guidance.
const skills = path.join(release, personalRuntimeLayout.agentSkills);
await rm(skills, { recursive: true, force: true });
manifest.files = manifest.files.filter(
  (file) => !file.path.startsWith(`${personalRuntimeLayout.agentSkills}/`),
);
for (const artifact of await stageDataTree(
  path.join(repository, "apps/runner/agent-skills"),
  release,
  personalRuntimeLayout.agentSkills,
)) {
  const absolute = path.join(release, artifact.path);
  manifest.files.push({
    mode: artifact.mode,
    path: artifact.path,
    sha256: createHash("sha256")
      .update(await readFile(absolute))
      .digest("hex"),
  });
  await setFileMode(absolute, 0o444);
  rebuilt.push(artifact.path);
}
await setFileMode(manifestPath, 0o600);
await writeFile(manifestPath, JSON.stringify(manifest));
await setFileMode(manifestPath, 0o444);
await readPersonalRuntimeRelease(release);
await writeFile(
  path.join(destination, "native-smoke-provenance.json"),
  JSON.stringify(
    {
      nativeDistributionSource: source,
      sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repository,
        encoding: "utf8",
      }).trim(),
      diffSha256: createHash("sha256")
        .update(execFileSync("git", ["diff", "HEAD"], { cwd: repository }))
        .digest("hex"),
      rebuilt,
      files: manifest.files.filter((file) => rebuilt.includes(file.path)),
    },
    null,
    2,
  ),
);
