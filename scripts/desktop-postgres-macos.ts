/** Build, relocate, and proof-verify unsigned macOS arm64 PostgreSQL distributions. */
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { sha256File } from "@opensteer/shared/fileDigest";
import {
  hashNativeInputs,
  nativeToolchainIdentity,
} from "../apps/desktop/scripts/native-build-cache.js";
import { runBounded } from "./command-runner.js";

export interface MacosPostgresSpec {
  readonly archiveName: string;
  readonly configureFlags: readonly string[];
  readonly directoryName: "postgres" | "postgres-17";
  readonly sha256: string;
  readonly sourceDirName: string;
  readonly url: string;
}

/** The oldest macOS the app installs on: `mac.minimumSystemVersion` in electron-builder.base.yml. */
export const postgresMinimumMacos = "13.0";

/**
 * Without a target the compiler builds for the macOS it runs on, and PostgreSQL then calls what only
 * that one has: on any older Mac the Home's database never starts. The compiler refuses such a call.
 */
const minimumMacosFlags = [
  `CFLAGS=-O2 -mmacosx-version-min=${postgresMinimumMacos} -Werror=unguarded-availability-new`,
  `LDFLAGS=-mmacosx-version-min=${postgresMinimumMacos}`,
];

export const MACOS_POSTGRES_SPECS: readonly [MacosPostgresSpec, MacosPostgresSpec] = [
  // Keep macOS system zlib (/usr/lib/libz.1.dylib) enabled on PostgreSQL 18 so
  // pg_dump/pg_restore support gzip-compressed custom archives matching Cloud Computers.
  {
    archiveName: "postgres-18.tar.bz2",
    configureFlags: ["--without-icu", "--without-readline", "--without-lz4", "--without-zstd"],
    directoryName: "postgres",
    sha256: "441dfae4280cae3e0425e5f876f80559fb0731c140f1aae22b3e5a54d0411bfd",
    sourceDirName: "postgresql-18.7",
    url: "https://ftp.postgresql.org/pub/source/v18.7/postgresql-18.7.tar.bz2",
  },
  // Minimal legacy PostgreSQL 17 server bundled for automatic 17 -> 18 upgrades
  // because updates replace Opensteer.app in place.
  {
    archiveName: "postgres-17.tar.bz2",
    configureFlags: [
      "--without-icu",
      "--without-readline",
      "--without-zlib",
      "--without-lz4",
      "--without-zstd",
    ],
    directoryName: "postgres-17",
    sha256: "dd27f2b3c59e73ed14aa3324901242bf69a032a6347805f274e6260322d42979",
    sourceDirName: "postgresql-17.11",
    url: "https://ftp.postgresql.org/pub/source/v17.11/postgresql-17.11.tar.bz2",
  },
];

export const POSTGRES_PROOF_FILENAME = "postgres-proof.json";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);

export const postgresProofSchema = z.strictObject({
  schemaVersion: z.literal(1),
  recipeSha256: digestSchema,
  arch: z.string().min(1),
  outDir: z.string().min(1),
  cppflags: z.string(),
  cppflagsDigest: digestSchema.optional(),
  toolchain: z.record(z.string(), z.string()),
  sources: z.strictObject({
    postgres: digestSchema,
    "postgres-17": digestSchema,
  }),
  trees: z.strictObject({
    postgres: digestSchema,
    "postgres-17": digestSchema,
  }),
});

export type PostgresProof = z.infer<typeof postgresProofSchema>;

const disallowedCompilerEnvPattern =
  /^(?:SWIFT|CLANG|CC$|CCC_|CXX|CFLAGS|LDFLAGS|LD$|LD_|AR$|ASFLAGS|ARCHFLAGS|SDKROOT|CPATH|C_INCLUDE_PATH|CPLUS_INCLUDE_PATH|OBJC_INCLUDE_PATH|LIBRARY_PATH|DYLD_|MACOSX_DEPLOYMENT_TARGET|ARCHS$|TOOLCHAINS$|DEVELOPER_TOOLCHAINS_DIR|GCC_|COMPILER_PATH|PKG_CONFIG|OTHER_.*FLAGS|SOURCE_DATE_EPOCH|ZERO_AR_DATE)/u;

/**
 * Check for ambient compiler/linker overrides that would make a cached PostgreSQL
 * build non-reproducible. Mirrors `nativeReleaseInputs`: allows bounded `-I/...`
 * tokens in `CPPFLAGS` (recorded in the proof) and rejects other overrides.
 */
export function inspectPostgresCompilerEnv(
  environment: NodeJS.ProcessEnv = process.env,
):
  | { readonly cacheable: true; readonly cppflags: string }
  | { readonly cacheable: false; readonly reason: string } {
  if (environment.OPENSTEER_POSTGRES_BUILD_CACHE === "off") {
    return { cacheable: false, reason: "OPENSTEER_POSTGRES_BUILD_CACHE=off" };
  }
  const disallowed = Object.keys(environment).find((key) => {
    const value = environment[key];
    return value !== undefined && value !== "" && disallowedCompilerEnvPattern.test(key);
  });
  if (disallowed) {
    return { cacheable: false, reason: `ambient compiler variable ${disallowed} is set` };
  }
  const includeFlags = environment.CPPFLAGS?.trim().split(/\s+/u).filter(Boolean) ?? [];
  if (includeFlags.some((flag) => !/^-I\/[A-Za-z0-9_@./+-]+$/u.test(flag))) {
    return { cacheable: false, reason: "unsupported CPPFLAGS override" };
  }
  return { cacheable: true, cppflags: includeFlags.join(" ") };
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd?: string,
  capture?: boolean,
) => Promise<string>;

function defaultRunner(root: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): CommandRunner {
  return (command, args, cwd = root, capture = false) =>
    runBounded(command, args, {
      cwd,
      env,
      ...(signal ? { signal } : {}),
      timeoutMs: 900_000,
      inheritOutput: !capture,
    });
}

async function downloadVerified(
  run: CommandRunner,
  url: string,
  filename: string,
  digest: string,
): Promise<void> {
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
  if ((await sha256File(filename)) !== digest) {
    throw new Error(`Upstream digest mismatch: ${path.basename(filename)}`);
  }
}

export async function buildRelocatablePostgres(options: {
  readonly out: string;
  readonly root: string;
  readonly run: CommandRunner;
  readonly spec: MacosPostgresSpec;
}): Promise<void> {
  const { out, root, run, spec } = options;
  const prefix = path.join(out, spec.directoryName);
  const archive = path.join(out, spec.archiveName);
  const source = path.join(out, spec.sourceDirName);
  await rm(source, { recursive: true, force: true });
  await downloadVerified(run, spec.url, archive, spec.sha256);
  await run("tar", ["-xjf", archive, "-C", out]);
  await run(
    path.join(source, "configure"),
    [`--prefix=${prefix}`, ...spec.configureFlags, ...minimumMacosFlags],
    source,
  );
  await run("make", ["-j4"], source);
  await run("make", ["install"], source);
  // Relocate our own build before the runtime's external-dependency gate checks it.
  for (const directory of ["bin", "lib"]) {
    const base = path.join(prefix, directory);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(base, entry.name);
      const kind = await run("file", [file], root, true);
      if (!kind.includes("Mach-O")) continue;
      if (entry.name.endsWith(".dylib")) {
        await run("install_name_tool", ["-id", `@loader_path/${entry.name}`, file]);
      }
      const libraries = (await run("otool", ["-L", file], root, true)).split("\n").slice(1);
      for (const line of libraries) {
        const dependency = line.trim().split(" (", 1)[0]!;
        if (!dependency.startsWith(prefix + "/")) continue;
        const relative = path.relative(base, dependency);
        await run("install_name_tool", ["-change", dependency, `@loader_path/${relative}`, file]);
      }
    }
  }
}

async function resolveCanonicalOut(out: string): Promise<string> {
  await mkdir(out, { recursive: true });
  return realpath(out);
}

async function hashCppflagsIncludeRoots(cppflags: string): Promise<string | undefined> {
  const flags = cppflags.trim().split(/\s+/u).filter(Boolean);
  if (flags.length === 0) return undefined;
  const roots: Array<{ readonly name: string; readonly path: string }> = flags.map(
    (flag, index) => ({
      name: `include-${index}`,
      path: flag.slice(2),
    }),
  );
  for (const [index, flag] of flags.entries()) {
    const include = flag.slice(2);
    if (/^\/opt\/homebrew\/opt\/openjdk(?:@\d+)?\/include\/?$/u.test(include)) {
      roots.push({
        name: `include-${index}-jdk-headers`,
        path: path.join(include, "../libexec/openjdk.jdk/Contents/Home/include"),
      });
    }
  }
  const hashed = await hashNativeInputs(roots, { cppflags });
  return hashed.digest;
}

export async function computePostgresProof(options: {
  readonly out: string;
  readonly recipePath: string;
  readonly toolchain: Readonly<Record<string, string>>;
  readonly arch: string;
  readonly cppflags: string;
}): Promise<PostgresProof> {
  const canonicalOut = await resolveCanonicalOut(options.out);
  const recipeSha256 = await sha256File(options.recipePath);
  const cppflagsDigest = await hashCppflagsIncludeRoots(options.cppflags);
  const postgresDir = path.join(canonicalOut, "postgres");
  const postgres17Dir = path.join(canonicalOut, "postgres-17");
  const hashed = await hashNativeInputs(
    [
      { name: "postgres", path: postgresDir },
      { name: "postgres-17", path: postgres17Dir },
    ],
    {},
  );
  const byName = Object.fromEntries(hashed.roots.map((entry) => [entry.name, entry.sha256]));
  return postgresProofSchema.parse({
    schemaVersion: 1,
    recipeSha256,
    arch: options.arch,
    outDir: canonicalOut,
    cppflags: options.cppflags,
    ...(cppflagsDigest ? { cppflagsDigest } : {}),
    toolchain: { ...options.toolchain },
    sources: {
      postgres: MACOS_POSTGRES_SPECS[0].sha256,
      "postgres-17": MACOS_POSTGRES_SPECS[1].sha256,
    },
    trees: {
      postgres: byName["postgres"],
      "postgres-17": byName["postgres-17"],
    },
  });
}

export async function verifyCachedPostgres(options: {
  readonly out: string;
  readonly recipePath: string;
  readonly toolchain: Readonly<Record<string, string>>;
  readonly arch: string;
  readonly cppflags: string;
}): Promise<
  | { readonly valid: true; readonly proof: PostgresProof }
  | { readonly valid: false; readonly reason: string }
> {
  const canonicalOut = await resolveCanonicalOut(options.out);
  const proofPath = path.join(canonicalOut, POSTGRES_PROOF_FILENAME);
  let proofMeta;
  try {
    proofMeta = await lstat(proofPath);
  } catch {
    return { valid: false, reason: "missing postgres-proof.json" };
  }
  if (!proofMeta.isFile() || proofMeta.isSymbolicLink()) {
    return { valid: false, reason: "postgres-proof.json is not a regular file" };
  }
  let stored: PostgresProof;
  try {
    stored = postgresProofSchema.parse(JSON.parse(await readFile(proofPath, "utf8")));
  } catch (error) {
    return {
      valid: false,
      reason: `invalid postgres-proof.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const recipeSha256 = await sha256File(options.recipePath);
  if (stored.recipeSha256 !== recipeSha256) {
    return { valid: false, reason: "recipe digest mismatch" };
  }
  if (stored.arch !== options.arch) {
    return { valid: false, reason: `arch mismatch (${stored.arch} != ${options.arch})` };
  }
  if (stored.outDir !== canonicalOut) {
    return { valid: false, reason: `prefix mismatch (${stored.outDir} != ${canonicalOut})` };
  }
  if (stored.cppflags !== options.cppflags) {
    return { valid: false, reason: "CPPFLAGS mismatch" };
  }
  let currentCppflagsDigest: string | undefined;
  try {
    currentCppflagsDigest = await hashCppflagsIncludeRoots(options.cppflags);
  } catch (error) {
    return {
      valid: false,
      reason: `failed to hash CPPFLAGS include roots: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (stored.cppflagsDigest !== currentCppflagsDigest) {
    return { valid: false, reason: "CPPFLAGS include tree digest mismatch" };
  }
  if (canonicalJson(stored.toolchain) !== canonicalJson(options.toolchain)) {
    return { valid: false, reason: "toolchain identity mismatch" };
  }
  if (
    stored.sources.postgres !== MACOS_POSTGRES_SPECS[0].sha256 ||
    stored.sources["postgres-17"] !== MACOS_POSTGRES_SPECS[1].sha256
  ) {
    return { valid: false, reason: "upstream source pin mismatch" };
  }
  try {
    const recomputed = await computePostgresProof({
      out: canonicalOut,
      recipePath: options.recipePath,
      toolchain: options.toolchain,
      arch: options.arch,
      cppflags: options.cppflags,
    });
    if (canonicalJson(recomputed.trees) !== canonicalJson(stored.trees)) {
      return { valid: false, reason: "cached PostgreSQL output tree digest mismatch" };
    }
    return { valid: true, proof: stored };
  } catch (error) {
    return {
      valid: false,
      reason: `failed to hash cached PostgreSQL trees: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function prepareMacosPostgres(options: {
  readonly out: string;
  readonly root: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly recipePath?: string;
  readonly arch?: string;
  readonly readToolchain?: () => Promise<Readonly<Record<string, string>>>;
  readonly buildSpec?: (spec: MacosPostgresSpec) => Promise<void>;
}): Promise<{ readonly cacheHit: boolean; readonly cacheable: boolean }> {
  const env = options.env ?? process.env;
  const arch = options.arch ?? process.arch;
  const recipePath = options.recipePath ?? fileURLToPath(import.meta.url);
  const canonicalOut = await resolveCanonicalOut(options.out);
  const proofPath = path.join(canonicalOut, POSTGRES_PROOF_FILENAME);
  const run = defaultRunner(options.root, env, options.signal);
  const buildSpec =
    options.buildSpec ??
    ((spec: MacosPostgresSpec) =>
      buildRelocatablePostgres({ out: canonicalOut, root: options.root, run, spec }));

  const envCheck = inspectPostgresCompilerEnv(env);
  if (!envCheck.cacheable) {
    process.stdout.write(`PostgreSQL cache disabled: ${envCheck.reason}; building fresh.\n`);
    await Promise.all([
      rm(path.join(canonicalOut, "postgres"), { recursive: true, force: true }),
      rm(path.join(canonicalOut, "postgres-17"), { recursive: true, force: true }),
      ...MACOS_POSTGRES_SPECS.map((spec) =>
        rm(path.join(canonicalOut, spec.sourceDirName), { recursive: true, force: true }),
      ),
      rm(proofPath, { force: true }),
    ]);
    for (const spec of MACOS_POSTGRES_SPECS) await buildSpec(spec);
    return { cacheHit: false, cacheable: false };
  }

  const toolchain = await (
    options.readToolchain ?? (() => nativeToolchainIdentity(undefined, env))
  )();

  const verification = await verifyCachedPostgres({
    out: canonicalOut,
    recipePath,
    toolchain,
    arch,
    cppflags: envCheck.cppflags,
  });
  if (verification.valid) {
    process.stdout.write("PostgreSQL distributions cache: hit (proof verified)\n");
    return { cacheHit: true, cacheable: true };
  }

  process.stdout.write(
    `PostgreSQL distributions cache: miss (${verification.reason}); building from pinned sources.\n`,
  );
  await Promise.all([
    rm(path.join(canonicalOut, "postgres"), { recursive: true, force: true }),
    rm(path.join(canonicalOut, "postgres-17"), { recursive: true, force: true }),
    ...MACOS_POSTGRES_SPECS.map((spec) =>
      rm(path.join(canonicalOut, spec.sourceDirName), { recursive: true, force: true }),
    ),
    rm(proofPath, { force: true }),
  ]);
  for (const spec of MACOS_POSTGRES_SPECS) await buildSpec(spec);

  const proof = await computePostgresProof({
    out: canonicalOut,
    recipePath,
    toolchain,
    arch,
    cppflags: envCheck.cppflags,
  });
  await writeFile(proofPath, `${JSON.stringify(proof, null, 2)}\n`, { mode: 0o600 });
  return { cacheHit: false, cacheable: true };
}

const usage = `Usage: pnpm exec tsx scripts/desktop-postgres-macos.ts --out /absolute/dir [--help]

Build or verify cached unsigned macOS arm64 PostgreSQL 18.7 and legacy 17.11 distributions
from pinned upstream sources and write postgres-proof.json.

Options:
  --out DIR     Required. Output directory outside the checkout
  -h, --help    Show this help
`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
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
  const root = path.resolve(import.meta.dirname, "..");
  const out = path.resolve(z.string().min(1).parse(values.out));
  if (out === root || out.startsWith(root + path.sep)) {
    throw new Error("PostgreSQL build output must be outside the checkout.");
  }
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Requires an arm64 Mac.");
  }
  const signal = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(name, () => signal.abort(new Error(`Interrupted by ${name}`)));
  }
  const result = await prepareMacosPostgres({ out, root, env: process.env, signal: signal.signal });
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `cache_hit=${result.cacheHit}\ncacheable=${result.cacheable}\nready=true\n`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main();
}
