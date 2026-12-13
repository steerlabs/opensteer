import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  EXPO_UPDATES_OVERRIDE_ENV_KEYS,
  MOBILE_OTA_ENV_KEYS,
  PRODUCTION_ACCOUNT_ORIGIN,
  PRODUCTION_PORTAL_ORIGIN,
  generateMobileIosFingerprint,
  resolveIosUpdatesSettings,
  shellSingleQuote,
  verifyPreparedIosUpdatesConfig,
} from "./mobile-ios-ota.ts";
import { stampReleaseVersion } from "./release-version.cjs";

const defaultMobileRoot = path.resolve(import.meta.dirname, "../apps/mobile");

const unsetForRelease = [
  // Expo also checks Android inputs when evaluating the config for iOS.
  "OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE",
  "EXPO_NO_CLIENT_ENV_VARS",
  "EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE",
  "EXPO_PUBLIC_OPENSTEER_MOCK",
  "SKIP_BUNDLING",
  ...MOBILE_OTA_ENV_KEYS,
  ...EXPO_UPDATES_OVERRIDE_ENV_KEYS,
];

function releaseSettings(
  env: Readonly<Record<string, string | undefined>>,
  mobileRoot: string,
): Record<string, string> {
  const build = env.OPENSTEER_MOBILE_BUILD_NUMBER;
  if (!build || !/^[1-9][0-9]*$/u.test(build)) {
    throw new Error("OPENSTEER_MOBILE_BUILD_NUMBER must be a positive whole number");
  }
  const updates = resolveIosUpdatesSettings(env, mobileRoot, { allowDisabled: true });
  return {
    OPENSTEER_MOBILE_BUILD_NUMBER: build,
    CI: "1",
    LANG: "en_US.UTF-8",
    EXPO_NO_DOTENV: "1",
    EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: PRODUCTION_ACCOUNT_ORIGIN,
    EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: PRODUCTION_PORTAL_ORIGIN,
    // Prebuilt React Native dependencies leave unresolved symbols at Release link time.
    RCT_USE_RN_DEP: "0",
    RCT_USE_PREBUILT_RNCORE: "0",
    ...updates.env,
  };
}

export function iosReleaseEnv(
  env: Readonly<Record<string, string | undefined>>,
  mobileRoot = defaultMobileRoot,
): NodeJS.ProcessEnv {
  const release = { ...env };
  for (const key of unsetForRelease) delete release[key];
  for (const key of Object.keys(release)) {
    if (key.startsWith("EXPO_PUBLIC_OPENSTEER_MOCK_")) delete release[key];
  }
  return { ...release, ...releaseSettings(env, mobileRoot) };
}

// Expo and expo-updates source this file when Xcode bundles JS and writes
// EXUpdates.bundle/fingerprint, often in a stripped shell without terminal env vars
// or node/pnpm on PATH.
export function writeXcodeReleaseEnv(
  ios: string,
  env: Readonly<Record<string, string | undefined>>,
  mobileRoot = defaultMobileRoot,
  nodeBinary = process.execPath,
): void {
  const file = path.join(ios, ".xcode.env.local");
  const local = existsSync(file) ? readFileSync(file, "utf8") : "";
  const existing = local.replace(
    /\n?# Opensteer release\n[\s\S]*?\n# End Opensteer release\n/u,
    "",
  );
  const header =
    /\bNODE_BINARY=/u.test(existing) || existing.trim().length > 0
      ? existing.replace(/\n*$/u, "")
      : `export NODE_BINARY=${shellSingleQuote(nodeBinary)}`;
  const exports = Object.entries(releaseSettings(env, mobileRoot)).map(
    ([key, value]) => `  export ${key}=${shellSingleQuote(value)}`,
  );
  writeFileSync(
    file,
    [
      header,
      "# Opensteer release",
      'if [ "${CONFIGURATION:-}" = Release ]; then',
      `  unset ${unsetForRelease.join(" ")} "\${!EXPO_PUBLIC_OPENSTEER_MOCK_@}"`,
      // Ensure Expo/RN autolinking subprocesses inside Xcode's stripped shell find `node` and `pnpm`.
      '  if [ -n "${NODE_BINARY:-}" ]; then',
      '    export PATH="$(dirname "$NODE_BINARY"):/opt/homebrew/bin:/usr/local/bin:$PATH"',
      "  fi",
      ...exports,
      "fi",
      "# End Opensteer release",
      "",
    ].join("\n"),
  );
}

if (import.meta.main) {
  if (process.argv.length > 2) {
    console.log(
      "Usage:\n" +
        "  OPENSTEER_MOBILE_BUILD_NUMBER=N OPENSTEER_MOBILE_EAS_PROJECT_ID=<uuid> \\\n" +
        "    [OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE=./certs/certificate.pem] \\\n" +
        "    pnpm --filter @opensteer/mobile prebuild:ios:release\n\n" +
        "Stamps the root package.json in a clean full-history checkout, regenerates ios/,\n" +
        "installs pods, configures Xcode Release bundling + expo-updates, verifies Expo.plist,\n" +
        "and prints the iOS runtime fingerprint for future OTA updates. No signing or upload.\n" +
        "Pass OPENSTEER_MOBILE_UPDATES_ENABLED=0 to opt out of OTA updates explicitly.",
    );
    process.exit(process.argv.length === 3 && ["--help", "-h"].includes(process.argv[2]!) ? 0 : 1);
  }

  const root = path.resolve(import.meta.dirname, "..");
  const cwd = path.join(root, "apps/mobile");
  const updates = resolveIosUpdatesSettings(process.env, cwd, { allowDisabled: true });
  const env = iosReleaseEnv(process.env, cwd);
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const version = stampReleaseVersion(root, sha);
  execFileSync(
    "pnpm",
    ["exec", "expo", "prebuild", "--clean", "--platform", "ios", "--no-install"],
    {
      cwd,
      env,
      stdio: "inherit",
    },
  );
  const ios = path.join(cwd, "ios");
  execFileSync("pod", ["install"], { cwd: ios, env, stdio: "inherit" });
  writeXcodeReleaseEnv(ios, env, cwd);
  verifyPreparedIosUpdatesConfig(
    ios,
    cwd,
    updates.enabled
      ? {
          enabled: true,
          projectId: updates.projectId,
          channel: updates.channel,
          certificatePem: updates.certificatePem,
        }
      : { enabled: false },
  );

  if (updates.enabled) {
    const fingerprint = generateMobileIosFingerprint(cwd, env, {
      expectSigned: updates.certificateFile !== undefined,
    });
    console.log(
      [
        "",
        "iOS Release Prepared (OTA Updates Enabled)",
        `  Commit:      ${sha}`,
        `  Version:     ${version} (build ${env.OPENSTEER_MOBILE_BUILD_NUMBER})`,
        `  EAS Project: ${updates.projectId}`,
        `  Channel:     ${updates.channel}`,
        `  Code Sign:   ${updates.certificateFile ? `enabled (${updates.certificateFile})` : "unsigned"}`,
        `  Runtime:     ${fingerprint.hash}`,
        "",
        "After archiving in Xcode, confirm EXUpdates.bundle/fingerprint matches the Runtime above.",
        "Record that runtime hash (or keep the .xcarchive) for future `publish:ios:update` runs.",
      ].join("\n"),
    );
  } else {
    console.log(
      `\niOS Release Prepared (OTA updates disabled) — commit ${sha}, version ${version} (build ${env.OPENSTEER_MOBILE_BUILD_NUMBER})`,
    );
  }
}
