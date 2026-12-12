import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stampReleaseVersion } from "./release-version.cjs";

const unsetForRelease = [
  // Expo also checks Android inputs when evaluating the config for iOS.
  "OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE",
  "EXPO_NO_CLIENT_ENV_VARS",
  "EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE",
  "EXPO_PUBLIC_OPENSTEER_MOCK",
  "SKIP_BUNDLING",
];

function releaseSettings(build: string | undefined) {
  if (!build || !/^[1-9][0-9]*$/u.test(build)) {
    throw new Error("OPENSTEER_MOBILE_BUILD_NUMBER must be a positive whole number");
  }
  return {
    OPENSTEER_MOBILE_BUILD_NUMBER: build,
    CI: "1",
    LANG: "en_US.UTF-8",
    EXPO_NO_DOTENV: "1",
    EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "https://accounts.opensteer.com",
    EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: "https://app.opensteer.com",
    // Prebuilt React Native dependencies leave unresolved symbols at Release link time.
    RCT_USE_RN_DEP: "0",
    RCT_USE_PREBUILT_RNCORE: "0",
  };
}

export function iosReleaseEnv(
  env: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const release = { ...env };
  for (const key of unsetForRelease) delete release[key];
  for (const key of Object.keys(release)) {
    if (key.startsWith("EXPO_PUBLIC_OPENSTEER_MOCK_")) delete release[key];
  }
  return { ...release, ...releaseSettings(env.OPENSTEER_MOBILE_BUILD_NUMBER) };
}

// Expo sources this file last when Xcode bundles JavaScript, often in a different shell.
export function writeXcodeReleaseEnv(ios: string, build: string | undefined): void {
  const file = path.join(ios, ".xcode.env.local");
  const local = existsSync(file) ? readFileSync(file, "utf8") : "";
  const existing = local.replace(/\n# Opensteer release\n[\s\S]*?\n# End Opensteer release\n/u, "");
  const exports = Object.entries(releaseSettings(build)).map(
    ([key, value]) => `  export ${key}='${value}'`,
  );
  writeFileSync(
    file,
    [
      existing,
      "# Opensteer release",
      'if [ "${CONFIGURATION:-}" = Release ]; then',
      `  unset ${unsetForRelease.join(" ")} "\${!EXPO_PUBLIC_OPENSTEER_MOCK_@}"`,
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
      "Usage: OPENSTEER_MOBILE_BUILD_NUMBER=N pnpm --filter @opensteer/mobile prebuild:ios:release\n" +
        "Stamps the root package.json in a clean full-history checkout, generates ios/, installs pods and configures Xcode Release bundling. No signing or upload.",
    );
    process.exit(process.argv.length === 3 && ["--help", "-h"].includes(process.argv[2]!) ? 0 : 1);
  }

  const env = iosReleaseEnv(process.env);
  const root = path.resolve(import.meta.dirname, "..");
  const cwd = path.join(root, "apps/mobile");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  stampReleaseVersion(root, sha);
  execFileSync("pnpm", ["exec", "expo", "prebuild", "--platform", "ios", "--no-install"], {
    cwd,
    env,
    stdio: "inherit",
  });
  const ios = path.join(cwd, "ios");
  execFileSync("pod", ["install"], { cwd: ios, env, stdio: "inherit" });
  writeXcodeReleaseEnv(ios, env.OPENSTEER_MOBILE_BUILD_NUMBER);
}
