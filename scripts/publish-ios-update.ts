import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  EXPO_UPDATES_OVERRIDE_ENV_KEYS,
  MOBILE_OTA_ENV_KEYS,
  PRODUCTION_ACCOUNT_ORIGIN,
  PRODUCTION_PORTAL_ORIGIN,
  assertCertificateMatchesPrivateKey,
  generateMobileIosFingerprint,
  parseRuntimeVersion,
  readArchiveRuntimeVersion,
  resolveIosUpdatesSettings,
  shellSingleQuote,
  validateUpdatesPrivateKeyFile,
} from "./mobile-ios-ota.ts";
import { verifyReleaseWorkspace } from "./release-version.cjs";

const defaultMobileRoot = path.resolve(import.meta.dirname, "../apps/mobile");

const unsetForUpdate = [
  "OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE",
  "OPENSTEER_MOBILE_BUILD_NUMBER",
  "EXPO_NO_CLIENT_ENV_VARS",
  "EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE",
  "EXPO_PUBLIC_OPENSTEER_MOCK",
  "SKIP_BUNDLING",
  ...MOBILE_OTA_ENV_KEYS,
  ...EXPO_UPDATES_OVERRIDE_ENV_KEYS,
];

export interface PublishIosUpdateArgs {
  readonly help: boolean;
  readonly fingerprintOnly: boolean;
  readonly dryRun: boolean;
  readonly runtime: string | undefined;
  readonly archive: string | undefined;
  readonly message: string | undefined;
  readonly privateKey: string | undefined;
}

export interface PublishedEasUpdateRecord {
  readonly id?: string;
  readonly group?: string;
  readonly platform?: string;
  readonly runtimeVersion?: string;
}

export function parsePublishArgs(argv: readonly string[]): PublishIosUpdateArgs {
  let help = false;
  let fingerprintOnly = false;
  let dryRun = false;
  let runtime: string | undefined;
  let archive: string | undefined;
  let message: string | undefined;
  let privateKey: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const takeValue = (flag: string): string => {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      return next;
    };
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--fingerprint-only":
        fingerprintOnly = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--runtime":
        runtime = takeValue("--runtime");
        break;
      case "--archive":
        archive = takeValue("--archive");
        break;
      case "--message":
        message = takeValue("--message");
        break;
      case "--private-key":
        privateKey = takeValue("--private-key");
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { help, fingerprintOnly, dryRun, runtime, archive, message, privateKey };
}

export function iosUpdateEnv(
  env: Readonly<Record<string, string | undefined>>,
  mobileRoot = defaultMobileRoot,
): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const key of unsetForUpdate) delete clean[key];
  for (const key of Object.keys(clean)) {
    if (key.startsWith("EXPO_PUBLIC_OPENSTEER_MOCK_")) delete clean[key];
  }
  const updates = resolveIosUpdatesSettings(env, mobileRoot, { allowDisabled: false });
  return {
    ...clean,
    CI: "1",
    LANG: "en_US.UTF-8",
    EXPO_NO_DOTENV: "1",
    EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: PRODUCTION_ACCOUNT_ORIGIN,
    EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: PRODUCTION_PORTAL_ORIGIN,
    ...updates.env,
    // Enforced inside app.config.ts so conflicting remote EAS production env vars abort before export.
    OPENSTEER_MOBILE_STRICT_PRODUCTION: "1",
    OPENSTEER_MOBILE_EXPECTED_EAS_PROJECT_ID: updates.projectId,
    OPENSTEER_MOBILE_EXPECTED_UPDATES_CHANNEL: updates.channel,
    OPENSTEER_MOBILE_EXPECTED_CERTIFICATE_FILE: updates.certificateFile ?? "",
  };
}

export function buildEasUpdateArgs(options: {
  readonly channel: string;
  readonly message: string;
  readonly privateKeyPath: string | undefined;
}): string[] {
  return [
    "update",
    "--platform",
    "ios",
    "--channel",
    options.channel,
    "--environment",
    "production",
    "--message",
    options.message,
    ...(options.privateKeyPath === undefined ? [] : ["--private-key-path", options.privateKeyPath]),
    "--json",
    "--non-interactive",
  ];
}

export function verifyPublishedEasUpdateJson(
  stdout: string,
  expectedRuntime: string,
): readonly PublishedEasUpdateRecord[] {
  const start = stdout.indexOf("[");
  if (start === -1) {
    throw new Error("`eas update --json` returned no JSON update list");
  }
  const parsed = JSON.parse(stdout.slice(start)) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("`eas update --json` returned an empty update list");
  }
  const records = parsed as readonly PublishedEasUpdateRecord[];
  for (const record of records) {
    if (record.runtimeVersion !== expectedRuntime) {
      throw new Error(
        `EAS published unexpected runtimeVersion ${String(record.runtimeVersion)} (expected ${expectedRuntime}). Roll back immediately if this reached production.`,
      );
    }
  }
  return records;
}

function assertCleanOrStampedCheckout(root: string): void {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const status = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (!status) return;
  // Accept a clean checkout or the exact release-version manifest stamp from prebuild:ios:release.
  verifyReleaseWorkspace(root, sha);
}

function defaultUpdateMessage(root: string): string {
  const subject = execFileSync("git", ["log", "-1", "--pretty=%s"], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .slice(0, 120);
  const sha = execFileSync("git", ["rev-parse", "--short=9", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  return `${subject} (${sha})`;
}

const usage = [
  "Usage:",
  "  OPENSTEER_MOBILE_EAS_PROJECT_ID=<uuid> pnpm --filter @opensteer/mobile fingerprint:ios",
  "",
  "  OPENSTEER_MOBILE_EAS_PROJECT_ID=<uuid> \\",
  "    [OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE=./certs/certificate.pem] \\",
  "    pnpm --filter @opensteer/mobile publish:ios:update \\",
  "    --runtime <archived-fingerprint> | --archive <path/to/Opensteer.xcarchive> \\",
  "    [--message <text>] [--private-key <path/to/private-key.pem>] [--dry-run]",
  "",
  "Publishes a compatibility-verified iOS OTA JS update via EAS Update.",
  "Refuses to publish unless the current checkout's native fingerprint matches the",
  "shipped archive's runtime version exactly.",
].join("\n");

if (import.meta.main) {
  const args = parsePublishArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage);
    process.exit(0);
  }

  const root = path.resolve(import.meta.dirname, "..");
  const mobileRoot = path.join(root, "apps/mobile");
  const callerCwd = process.env.INIT_CWD || process.cwd();
  const updates = resolveIosUpdatesSettings(process.env, mobileRoot, { allowDisabled: false });
  const env = iosUpdateEnv(process.env, mobileRoot);
  const expectSigned = updates.certificateFile !== undefined;
  const fingerprint = generateMobileIosFingerprint(mobileRoot, env, { expectSigned });

  if (args.fingerprintOnly) {
    console.log(
      JSON.stringify(
        {
          platform: "ios",
          runtimeVersion: fingerprint.hash,
          projectId: updates.projectId,
          channel: updates.channel,
          signed: expectSigned,
          sourcesCount: fingerprint.sources.length,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  if (!args.dryRun) {
    assertCleanOrStampedCheckout(root);
  }

  const runtimeFromArg = args.runtime ?? process.env.OPENSTEER_MOBILE_TARGET_RUNTIME;
  let targetRuntime: string;
  if (args.archive !== undefined && runtimeFromArg !== undefined) {
    const archiveRuntime = readArchiveRuntimeVersion(args.archive, callerCwd);
    const explicitRuntime = parseRuntimeVersion(runtimeFromArg, "--runtime");
    if (archiveRuntime !== explicitRuntime) {
      throw new Error(
        `--archive runtime (${archiveRuntime}) does not match --runtime (${explicitRuntime})`,
      );
    }
    targetRuntime = archiveRuntime;
  } else if (args.archive !== undefined) {
    targetRuntime = readArchiveRuntimeVersion(args.archive, callerCwd);
  } else if (runtimeFromArg !== undefined) {
    targetRuntime = parseRuntimeVersion(runtimeFromArg, "--runtime");
  } else {
    throw new Error(
      "Specify the shipped binary's runtime with --runtime <hash>, --archive <path>, or OPENSTEER_MOBILE_TARGET_RUNTIME",
    );
  }

  const rawPrivateKey = args.privateKey ?? process.env.OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE;
  if (expectSigned && !rawPrivateKey) {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE is set, so --private-key (or OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE) is required to sign the update",
    );
  }
  if (!expectSigned && rawPrivateKey) {
    throw new Error(
      "A private key was provided without OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE. Pass the matching signing certificate so the fingerprint matches the signed binary.",
    );
  }
  let privateKeyPath: string | undefined;
  if (rawPrivateKey !== undefined) {
    const validatedKey = validateUpdatesPrivateKeyFile(rawPrivateKey, callerCwd);
    assertCertificateMatchesPrivateKey(updates.certificatePem!, validatedKey.key);
    privateKeyPath = validatedKey.path;
  }

  if (fingerprint.hash !== targetRuntime) {
    throw new Error(
      [
        "Native fingerprint mismatch — refusing to publish an incompatible OTA update.",
        `  Shipped binary runtime: ${targetRuntime}`,
        `  Current checkout hash:  ${fingerprint.hash}`,
        "Cherry-pick the JS fix onto a commit with the shipped native fingerprint, or cut a new App Store build.",
      ].join("\n"),
    );
  }

  const message = args.message?.trim() || defaultUpdateMessage(root);
  const easArgs = buildEasUpdateArgs({
    channel: updates.channel,
    message,
    privateKeyPath,
  });

  if (args.dryRun) {
    const formattedArgs = easArgs.map((arg) =>
      /^[a-zA-Z0-9._/:=-]+$/u.test(arg) ? arg : shellSingleQuote(arg),
    );
    console.log(
      [
        "Dry run verified — ready to publish iOS OTA update:",
        `  Runtime:  ${fingerprint.hash}`,
        `  Channel:  ${updates.channel}`,
        `  Signed:   ${expectSigned ? `yes (${updates.certificateFile}, keypair verified)` : "no"}`,
        `  Command:  eas ${formattedArgs.join(" ")}`,
      ].join("\n"),
    );
    process.exit(0);
  }

  let stdout: string;
  try {
    stdout = execFileSync("eas", easArgs, {
      cwd: mobileRoot,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        "`eas` CLI was not found on PATH. Install it with `npm install -g eas-cli` and run `eas login`.",
      );
    }
    throw error;
  }

  const published = verifyPublishedEasUpdateJson(stdout, targetRuntime);
  for (const record of published) {
    console.log(
      `Published iOS OTA update — id: ${record.id ?? "unknown"}, group: ${record.group ?? "unknown"}, runtime: ${record.runtimeVersion}`,
    );
  }
}
