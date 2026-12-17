/**
 * Build all Windows x64 or Linux x64 package inputs from this checkout and pinned public upstream
 * sources, then package Opensteer, as `build-desktop-macos.ts` does for the Mac. A new Home
 * starts on PostgreSQL 18, so these releases carry no legacy PostgreSQL 17 to upgrade from.
 */
import { createRequire } from "node:module";
import { appendFile, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { sha256File } from "@opensteer/shared/fileDigest";
import { setFileMode } from "@opensteer/shared/privateFiles";
import {
  signWindowsProgram,
  windowsVcRuntimeLibraries,
} from "../apps/desktop/scripts/windows-signing.cjs";
import { runBounded } from "./command-runner.js";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const { verifyAgentPhoneRelease, agentPhoneReceiptName } =
  require("./release-agent-phone.cjs") as typeof import("./release-agent-phone.cjs");

const nodeVersion = "24.24.0";
const cloudflaredVersion = "2026.10.0";
const postgresVersion = "18.7";

/** Official distributions, each pinned by the digest its publisher lists. */
const upstream = {
  win32: {
    node: {
      url: `https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-win-x64.zip`,
      sha256: "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
      directory: `node-v${nodeVersion}-win-x64`,
    },
    cloudflared: {
      url: `https://github.com/cloudflare/cloudflared/releases/download/${cloudflaredVersion}/cloudflared-windows-amd64.exe`,
      sha256: "86aee4017b26625cee8484c113558f48effa4cd47f7aa05fcf425604e5d2b23c",
      name: "cloudflared.exe",
    },
  },
  linux: {
    node: {
      url: `https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-linux-x64.tar.xz`,
      sha256: "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
      directory: `node-v${nodeVersion}-linux-x64`,
    },
    cloudflared: {
      url: `https://github.com/cloudflare/cloudflared/releases/download/${cloudflaredVersion}/cloudflared-linux-amd64`,
      sha256: "d33ff2d14475178d2012c2c56beba87389ac5ded27649519f198a7d3134a99db",
      name: "cloudflared",
    },
  },
} as const;

/**
 * EnterpriseDB's Windows binaries, the build postgresql.org links for Windows, with its DLLs in
 * bin/. EnterpriseDB lists no digest, so this pins the reviewed download's.
 */
const windowsPostgres = {
  url: `https://get.enterprisedb.com/postgresql/postgresql-${postgresVersion}-1-windows-x64-binaries.zip`,
  sha256: "ead0bbc27fb678fa24dcf86b738981323042abd073c744103bf7f3aed23f9a33",
};

/** The source `build-desktop-macos.ts` builds the Mac's PostgreSQL 18 from. */
const postgresSource = {
  url: `https://ftp.postgresql.org/pub/source/v${postgresVersion}/postgresql-${postgresVersion}.tar.bz2`,
  sha256: "441dfae4280cae3e0425e5f876f80559fb0731c140f1aae22b3e5a54d0411bfd",
  directory: `postgresql-${postgresVersion}`,
};

export async function buildDesktopInstaller(operatingSystem: "linux" | "win32"): Promise<void> {
  const name = operatingSystem === "win32" ? "Windows" : "Linux";
  const usage = `Usage: pnpm desktop:build-release:${operatingSystem === "win32" ? "windows" : "linux"} --out /absolute/scratch [--unsigned] [--installer] [--help]

Build all ${name} x64 desktop package inputs (pinned Node, PostgreSQL ${postgresVersion}, cloudflared,
native helpers) from this checkout and package Opensteer.

Options:
  --out DIR     Required. Scratch/input directory outside the checkout
  --unsigned    Keyless proof: a development package unpacked into apps/desktop/release/
                (no signature, no updates, no production services, no Agent Phone APK)
  --installer   Windows only, with --unsigned: emit the unsigned NSIS installer, blockmap,
                and update feed instead of only an unpacked directory
  -h, --help    Show this help
`;
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      unsigned: { type: "boolean" },
      installer: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  if (!values.out)
    throw new Error("--out /absolute/dir (outside the checkout) is required. Run with --help.");
  const out = path.resolve(values.out);
  const unsigned = values.unsigned === true;
  const installer = values.installer === true;
  if (installer && !unsigned) throw new Error("--installer is only supported with --unsigned.");
  if (installer && operatingSystem !== "win32")
    throw new Error("--installer is only supported on Windows.");
  if (out === root || out.startsWith(root + path.sep))
    throw new Error("Build scratch must be outside the checkout");
  if (process.platform !== operatingSystem || process.arch !== "x64")
    throw new Error(`Requires an x64 ${name} machine`);

  const signal = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(name, () => signal.abort(new Error(`Interrupted by ${name}`)));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENSTEER_DESKTOP_TARGET_OS: operatingSystem,
    OPENSTEER_DESKTOP_TARGET_ARCH: "amd64",
    OPENSTEER_DESKTOP_RELEASE: unsigned ? "0" : "1",
  };
  const run = (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd?: string;
      readonly capture?: boolean;
      readonly timeoutMs?: number;
    } = {},
  ) =>
    runBounded(command, args, {
      cwd: options.cwd ?? root,
      env,
      signal: signal.signal,
      timeoutMs: options.timeoutMs ?? 900_000,
      inheritOutput: !options.capture,
    });
  const pnpm = z.string().min(1).parse(process.env.npm_execpath);
  const desktop = (...args: string[]) =>
    run(process.execPath, [pnpm, "--dir", "apps/desktop", ...args]);
  // The steps that sign every runtime and package program: a release signs hundreds of them
  // through Azure Artifact Signing, which outlasts the default bound.
  const signingDesktop = (...args: string[]) =>
    run(process.execPath, [pnpm, "--dir", "apps/desktop", ...args], { timeoutMs: 1_800_000 });
  const download = async (url: string, filename: string, digest: string) => {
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
      throw new Error(`Upstream digest mismatch: ${path.basename(filename)}`);
  };

  await mkdir(out, { recursive: true });
  const { version } = z
    .object({ version: z.string().regex(/^\d+\.\d+\.\d+$/u) })
    .parse(JSON.parse(await readFile(path.join(root, "package.json"), "utf8")));
  if (process.env.OPENSTEER_RELEASE_VERSION && process.env.OPENSTEER_RELEASE_VERSION !== version)
    throw new Error("Requested version differs from checkout");
  const sha = (await run("git", ["rev-parse", "HEAD"], { capture: true })).trim();
  if (process.env.OPENSTEER_SOURCE_REVISION && process.env.OPENSTEER_SOURCE_REVISION !== sha)
    throw new Error("Source revision differs from checkout");
  const { requireCanonicalReleaseIdentity } = require("./release-identity.cjs") as {
    requireCanonicalReleaseIdentity(root: string, environment: NodeJS.ProcessEnv): unknown;
  };
  requireCanonicalReleaseIdentity(root, {
    ...env,
    OPENSTEER_SOURCE_REVISION: sha,
    OPENSTEER_RELEASE_VERSION: version,
  });
  Object.assign(env, { OPENSTEER_SOURCE_REVISION: sha, OPENSTEER_RELEASE_VERSION: version });

  const pinned = upstream[operatingSystem];
  const nodeArchive = path.join(out, path.basename(pinned.node.url));
  await download(pinned.node.url, nodeArchive, pinned.node.sha256);
  await run(tar(), ["-xf", nodeArchive, "-C", out]);

  const postgres =
    operatingSystem === "win32"
      ? await windowsPostgresDistribution(out, run, download)
      : await linuxPostgresBuild(out, run, download);

  const cloudflared = path.join(out, pinned.cloudflared.name);
  await download(pinned.cloudflared.url, cloudflared, pinned.cloudflared.sha256);
  await setFileMode(cloudflared, 0o755);

  // The producer compiles from source before the release consumer verifies its digest.
  const releaseMode = env.OPENSTEER_DESKTOP_RELEASE;
  env.OPENSTEER_DESKTOP_RELEASE = "0";
  await desktop("build:process-supervisor");
  await desktop("build:chrome-native-host");
  // The Rust computer use driver (`native/computer-use-rs`), skipped with a note when this
  // checkout has none; resource staging then requires it for a release and pins its digest.
  await desktop("build:computer-use-helper");
  env.OPENSTEER_DESKTOP_RELEASE = releaseMode;
  const native = path.join(
    root,
    "apps/desktop/generated-native",
    `${operatingSystem === "win32" ? "windows" : "linux"}-amd64`,
  );
  const supervisor = path.join(
    native,
    `opensteer-process-supervisor${operatingSystem === "win32" ? ".exe" : ""}`,
  );
  // The reviewed input digest must cover the supervisor with its release signature.
  if (operatingSystem === "win32") await signWindowsProgram(supervisor, env);
  Object.assign(env, {
    OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE: postgres,
    OPENSTEER_PERSONAL_RUNTIME_NODE_SOURCE: path.join(out, pinned.node.directory),
    OPENSTEER_PERSONAL_RUNTIME_SOURCE: path.join(out, "runtime"),
    OPENSTEER_PERSONAL_RUNTIME_OUTPUT: path.join(out, "runtime"),
    OPENSTEER_PROCESS_SUPERVISOR_BINARY_SOURCE: supervisor,
    OPENSTEER_PROCESS_SUPERVISOR_BINARY_SHA256: await sha256File(supervisor),
    OPENSTEER_CLOUDFLARED_BINARY_SOURCE: cloudflared,
    OPENSTEER_CLOUDFLARED_BINARY_SHA256: await sha256File(cloudflared),
    OPENSTEER_CLOUDFLARED_RELEASE_VERSION: cloudflaredVersion,
  });
  if (!unsigned) {
    const phone = path.join(root, "apps/desktop/generated-resources/agent-phone");
    // Resource staging replaces generated-resources, so the trusted producer
    // receipt must live outside that tree through after-pack verification.
    const receipt = path.join(out, agentPhoneReceiptName);
    await copyFile(path.join(phone, agentPhoneReceiptName), receipt);
    const digest = await sha256File(receipt);
    const expectedReceiptDigest = env.OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256?.trim();
    if (expectedReceiptDigest && expectedReceiptDigest !== digest)
      throw new Error(
        "Agent Phone release receipt digest disagrees with the trusted release input.",
      );
    verifyAgentPhoneRelease(phone, receipt, {
      sourceRevision: sha,
      version,
      receiptSha256: expectedReceiptDigest || digest,
    });
    Object.assign(env, {
      OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT: receipt,
      OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256: expectedReceiptDigest || digest,
    });
  }
  await signingDesktop("exec", "tsx", "scripts/build-personal-runtime.ts");
  await signingDesktop(
    operatingSystem === "win32" ? "package:win" : "package:linux",
    ...(unsigned ? ["--unsigned"] : []),
    ...(installer ? ["--installer"] : []),
  );
  await writeFile(
    path.join(out, "build-inputs.json"),
    `${JSON.stringify(
      {
        sourceRevision: sha,
        version,
        unsigned,
        ...(installer ? { installer: true } : {}),
        supervisorSha256: await sha256File(supervisor),
        cloudflaredSha256: await sha256File(cloudflared),
      },
      null,
      2,
    )}\n`,
  );
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `Built ${name} x64 ${version} from ${sha}.\n`,
    );
}

/**
 * Windows' own bsdtar reads zip archives; the GNU tar a Git Bash PATH finds first does not.
 * GNU tar on Linux reads the xz and bzip2 archives.
 */
function tar(): string {
  return process.platform === "win32"
    ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";
}

type Run = (
  command: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly capture?: boolean },
) => Promise<string>;
type Download = (url: string, filename: string, digest: string) => Promise<void>;

/**
 * PostgreSQL's Windows binaries, with the Visual C++ runtime beside its programs: Microsoft
 * supports shipping those DLLs app-locally, so the bundle runs where the redistributable was
 * never installed. They come from OPENSTEER_WINDOWS_VC_RUNTIME_DIR, else the build machine's
 * installed redistributable, and workerd takes its copies from here too.
 */
async function windowsPostgresDistribution(
  out: string,
  run: Run,
  download: Download,
): Promise<string> {
  const archive = path.join(out, "postgres-windows.zip");
  await download(windowsPostgres.url, archive, windowsPostgres.sha256);
  await run(tar(), ["-xf", archive, "-C", out]);
  const distribution = path.join(out, "pgsql");
  const runtime =
    process.env.OPENSTEER_WINDOWS_VC_RUNTIME_DIR?.trim() ||
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  for (const library of windowsVcRuntimeLibraries)
    await copyFile(path.join(runtime, library), path.join(distribution, "bin", library));
  return distribution;
}

/**
 * PostgreSQL built as the Mac's is, relocatable: every program and library finds the bundle's
 * own libraries through `$ORIGIN`, and `build-personal-runtime.ts` checks that closure.
 */
async function linuxPostgresBuild(out: string, run: Run, download: Download): Promise<string> {
  const prefix = path.join(out, "postgres");
  if (process.env.OPENSTEER_RELEASE_POSTGRES_CACHE_HIT === "true") return prefix;
  const archive = path.join(out, "postgres-18.tar.bz2");
  await download(postgresSource.url, archive, postgresSource.sha256);
  await run("tar", ["-xjf", archive, "-C", out]);
  const source = path.join(out, postgresSource.directory);
  await run(
    path.join(source, "configure"),
    [
      `--prefix=${prefix}`,
      "--without-icu",
      "--without-readline",
      "--without-lz4",
      "--without-zstd",
    ],
    { cwd: source },
  );
  // make passes `$$ORIGIN` to the linker as the literal `$ORIGIN`, a RUNPATH relative to each file.
  const rpath = "rpathdir=$$ORIGIN/../lib";
  await run("make", ["-j4", rpath], { cwd: source });
  await run("make", ["install", rpath], { cwd: source });
  return prefix;
}
