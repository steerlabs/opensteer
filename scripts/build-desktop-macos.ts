/** Build all package inputs from this checkout and pinned public upstream sources. */
import { createRequire } from "node:module";
import { appendFile, copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { sha256File } from "@opensteer/shared/fileDigest";
import { runBounded } from "./command-runner.js";
import { signedMacHelpers } from "./signed-mac-helpers.js";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const { readSigningMode, signingKeychainArguments, personalRuntimeSigningOptions } =
  require("../apps/desktop/scripts/signing-input.cjs") as typeof import("../apps/desktop/scripts/signing-input.cjs");
const { verifyAgentPhoneRelease, agentPhoneReceiptName } =
  require("./release-agent-phone.cjs") as typeof import("./release-agent-phone.cjs");
const usage = `Usage: pnpm desktop:build-release --out /absolute/scratch [--unsigned] [--help]

Build all macOS arm64 desktop package inputs (pinned Node, PostgreSQL 18 + legacy 17, cloudflared,
Agent Phone APK, native helpers) from this checkout and package Opensteer.app.

Options:
  --out DIR     Required. Scratch/input directory outside the checkout
  --unsigned    Keyless contributor proof into apps/desktop/release/contributor/mac-arm64/
                (ad-hoc signature, version 0.0.0, no updater metadata; refuses signing inputs
                and must never set OPENSTEER_DESKTOP_UPDATE_*; uses com.opensteer.opensteer,
                so it is NOT a trial beside an installed app — use scripts/desktop-trial.sh)
  -h, --help    Show this help
`;

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    unsigned: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  process.stdout.write(usage);
  process.exit(0);
}
if (!values.out) {
  throw new Error("--out /absolute/dir (outside the checkout) is required. Run with --help.");
}
const out = path.resolve(z.string().min(1).parse(values.out));
const unsigned = values.unsigned === true;
if (out === root || out.startsWith(root + path.sep))
  throw Error("Build scratch must be outside the checkout");
if (process.platform !== "darwin" || process.arch !== "arm64") throw Error("Requires an arm64 Mac");
const mode = readSigningMode({ ...process.env, OPENSTEER_DESKTOP_RELEASE: unsigned ? "0" : "1" });
if (unsigned && mode.mode !== "development") throw Error("Unsigned proof refuses signing inputs");
const signal = new AbortController();
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(name, () => signal.abort(Error(`Interrupted by ${name}`)));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  OPENSTEER_DESKTOP_TARGET_OS: "darwin",
  OPENSTEER_DESKTOP_TARGET_ARCH: "arm64",
  OPENSTEER_DESKTOP_RELEASE: unsigned ? "0" : "1",
};
async function run(command: string, args: readonly string[], cwd = root, capture = false) {
  return runBounded(command, args, {
    cwd,
    env,
    signal: signal.signal,
    timeoutMs: 2_700_000,
    inheritOutput: !capture,
  });
}
const pnpm = z.string().min(1).parse(process.env.npm_execpath);
async function desktop(...args: string[]) {
  await run(process.execPath, [pnpm, "--dir", "apps/desktop", ...args]);
}
async function download(url: string, filename: string, digest: string) {
  await run("curl", [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--proto",
    "=https",
    "--proto-redir",
    "=https",
    "--retry",
    "3",
    "--output",
    filename,
    url,
  ]);
  if ((await sha256File(filename)) !== digest)
    throw Error(`Upstream digest mismatch: ${path.basename(filename)}`);
}
await mkdir(out, { recursive: true });
const { version } = z
  .object({ version: z.string().regex(/^\d+\.\d+\.\d+$/u) })
  .parse(JSON.parse(await readFile(path.join(root, "package.json"), "utf8")));
if (process.env.OPENSTEER_RELEASE_VERSION && process.env.OPENSTEER_RELEASE_VERSION !== version)
  throw Error("Requested version differs from checkout");
const sha = (await run("git", ["rev-parse", "HEAD"], root, true)).trim();
const { requireCanonicalReleaseIdentity } = require("./release-identity.cjs") as {
  requireCanonicalReleaseIdentity(root: string, environment: NodeJS.ProcessEnv): unknown;
};
requireCanonicalReleaseIdentity(root, {
  ...env,
  OPENSTEER_SOURCE_REVISION: sha,
  OPENSTEER_RELEASE_VERSION: version,
});
if (process.env.OPENSTEER_SOURCE_REVISION && process.env.OPENSTEER_SOURCE_REVISION !== sha)
  throw Error("Source revision differs from checkout");
Object.assign(env, { OPENSTEER_SOURCE_REVISION: sha, OPENSTEER_RELEASE_VERSION: version });

// Official distributions, pinned independently of the runner's installed packages.
await download(
  "https://nodejs.org/dist/v24.22.2/node-v24.22.2-darwin-arm64.tar.gz",
  path.join(out, "node.tgz"),
  "aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a",
);
await run("tar", ["-xzf", path.join(out, "node.tgz"), "-C", out]);
const postgres = path.join(out, "postgres");
const postgresLegacy17 = path.join(out, "postgres-17");
async function buildRelocatablePostgres(spec: {
  readonly archiveName: string;
  readonly configureFlags: readonly string[];
  readonly prefix: string;
  readonly sha256: string;
  readonly sourceDirName: string;
  readonly url: string;
}): Promise<void> {
  const archive = path.join(out, spec.archiveName);
  await download(spec.url, archive, spec.sha256);
  await run("tar", ["-xjf", archive, "-C", out]);
  const source = path.join(out, spec.sourceDirName);
  await run(
    path.join(source, "configure"),
    [`--prefix=${spec.prefix}`, ...spec.configureFlags],
    source,
  );
  await run("make", ["-j4"], source);
  await run("make", ["install"], source);
  // Relocate our own build before the runtime's external-dependency gate checks it.
  for (const directory of ["bin", "lib"]) {
    const base = path.join(spec.prefix, directory);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(base, entry.name);
      const kind = await run("file", [file], root, true);
      if (!kind.includes("Mach-O")) continue;
      if (entry.name.endsWith(".dylib"))
        await run("install_name_tool", ["-id", `@loader_path/${entry.name}`, file]);
      const libraries = (await run("otool", ["-L", file], root, true)).split("\n").slice(1);
      for (const line of libraries) {
        const dependency = line.trim().split(" (", 1)[0]!;
        if (!dependency.startsWith(spec.prefix + "/")) continue;
        const relative = path.relative(base, dependency);
        await run("install_name_tool", ["-change", dependency, `@loader_path/${relative}`, file]);
      }
    }
  }
}
// Only the release workflow restores these source/toolchain-qualified, unsigned trees.
if (process.env.OPENSTEER_RELEASE_POSTGRES_CACHE_HIT !== "true") {
  // Keep macOS system zlib (/usr/lib/libz.1.dylib) enabled on PostgreSQL 18 so
  // pg_dump/pg_restore support gzip-compressed custom archives matching Cloud Computers.
  await buildRelocatablePostgres({
    archiveName: "postgres-18.tar.bz2",
    configureFlags: ["--without-icu", "--without-readline", "--without-lz4", "--without-zstd"],
    prefix: postgres,
    sha256: "441dfae4280cae3e0425e5f876f80559fb0731c140f1aae22b3e5a54d0411bfd",
    sourceDirName: "postgresql-18.7",
    url: "https://ftp.postgresql.org/pub/source/v18.7/postgresql-18.7.tar.bz2",
  });
  // Minimal legacy PostgreSQL 17 server bundled for automatic 17 -> 18 upgrades
  // because updates replace Opensteer.app in place.
  await buildRelocatablePostgres({
    archiveName: "postgres-17.tar.bz2",
    configureFlags: [
      "--without-icu",
      "--without-readline",
      "--without-zlib",
      "--without-lz4",
      "--without-zstd",
    ],
    prefix: postgresLegacy17,
    sha256: "dd27f2b3c59e73ed14aa3324901242bf69a032a6347805f274e6260322d42979",
    sourceDirName: "postgresql-17.11",
    url: "https://ftp.postgresql.org/pub/source/v17.11/postgresql-17.11.tar.bz2",
  });
}
await download(
  "https://github.com/cloudflare/cloudflared/releases/download/2026.10.0/cloudflared-darwin-arm64.tgz",
  path.join(out, "cloudflared.tgz"),
  "a2f79ff7b9420aa537d74af239f376da170bbabeb529aec416002adac6a72e70",
);
await run("tar", ["-xzf", path.join(out, "cloudflared.tgz"), "-C", out]);
// The producer compiles from source before the release consumer verifies its digest.
const releaseMode = env.OPENSTEER_DESKTOP_RELEASE;
env.OPENSTEER_DESKTOP_RELEASE = "0";
await desktop("build:process-supervisor");
await desktop("build:chrome-native-host");
await desktop("build:iphone-bridge");
env.OPENSTEER_DESKTOP_RELEASE = releaseMode;
const supervisor = path.join(
  root,
  "apps/desktop/generated-native/darwin-arm64/opensteer-process-supervisor",
);
const iphoneBridge = path.join(
  root,
  "apps/desktop/generated-native/darwin-arm64/opensteer-iphone-bridge",
);
const cloudflared = path.join(out, "cloudflared");
for (const file of [supervisor, cloudflared, iphoneBridge]) {
  await run("chmod", ["u+w", file]);
  await run("codesign", [
    "--force",
    ...signingKeychainArguments(env),
    "--sign",
    mode.mode === "signed" ? mode.signing.identity : "-",
    ...personalRuntimeSigningOptions(mode.mode === "signed" ? mode.signing.identity : "-"),
    ...(file === iphoneBridge ? ["--identifier", "com.opensteer.iphone-bridge"] : []),
    file,
  ]);
}
Object.assign(env, {
  OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE: postgres,
  OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE: postgresLegacy17,
  OPENSTEER_PERSONAL_RUNTIME_NODE_SOURCE: path.join(out, "node-v24.22.2-darwin-arm64"),
  OPENSTEER_PERSONAL_RUNTIME_SOURCE: path.join(out, "runtime"),
  OPENSTEER_PERSONAL_RUNTIME_OUTPUT: path.join(out, "runtime"),
  OPENSTEER_IPHONE_BRIDGE_BINARY_SOURCE: iphoneBridge,
  OPENSTEER_IPHONE_BRIDGE_BINARY_SHA256: await sha256File(iphoneBridge),
  OPENSTEER_PROCESS_SUPERVISOR_BINARY_SOURCE: supervisor,
  OPENSTEER_PROCESS_SUPERVISOR_BINARY_SHA256: await sha256File(supervisor),
  OPENSTEER_CLOUDFLARED_BINARY_SOURCE: cloudflared,
  OPENSTEER_CLOUDFLARED_BINARY_SHA256: await sha256File(cloudflared),
  OPENSTEER_CLOUDFLARED_RELEASE_VERSION: "2026.10.0",
});
if (unsigned) {
  await run(process.execPath, [pnpm, "build:agent-phone"]);
  await desktop("package:mac", "--unsigned");
} else {
  const phone = path.join(root, "apps/desktop/generated-resources/agent-phone");
  // Resource staging replaces generated-resources, so the trusted producer
  // receipt must live outside that tree through after-pack verification.
  const receipt = path.join(out, agentPhoneReceiptName);
  await copyFile(path.join(phone, agentPhoneReceiptName), receipt);
  const digest = await sha256File(receipt);
  verifyAgentPhoneRelease(phone, receipt, { sourceRevision: sha, version, receiptSha256: digest });
  Object.assign(env, {
    OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT: receipt,
    OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256: digest,
  });
  await desktop("exec", "tsx", "scripts/build-personal-runtime.ts");
  for (const helper of signedMacHelpers) await desktop(helper.command);
  await desktop("package:mac");
}
await writeFile(
  path.join(out, "build-inputs.json"),
  JSON.stringify(
    {
      sourceRevision: sha,
      version,
      unsigned,
      iphoneBridgeSha256: await sha256File(iphoneBridge),
      supervisorSha256: await sha256File(supervisor),
      cloudflaredSha256: await sha256File(cloudflared),
    },
    null,
    2,
  ) + "\n",
);
if (process.env.GITHUB_STEP_SUMMARY)
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `Built macOS arm64 ${version} from ${sha}.\n`);
