import { execFileSync } from "node:child_process";
import path from "node:path";
import { stampReleaseVersion } from "./release-version.cjs";

export function iosReleaseEnv(
  env: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const release = { ...env };
  const build = release.OPENSTEER_MOBILE_BUILD_NUMBER;
  if (!build || !/^[1-9][0-9]*$/u.test(build)) {
    throw new Error("OPENSTEER_MOBILE_BUILD_NUMBER must be a positive whole number");
  }

  // Expo also checks Android inputs when evaluating the config for iOS.
  delete release.OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE;
  delete release.EXPO_NO_CLIENT_ENV_VARS;
  delete release.EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE;
  delete release.EXPO_PUBLIC_OPENSTEER_MOCK;
  for (const key of Object.keys(release)) {
    if (key.startsWith("EXPO_PUBLIC_OPENSTEER_MOCK_")) delete release[key];
  }
  return {
    ...release,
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

if (import.meta.main) {
  if (process.argv.length > 2) {
    console.log(
      "Usage: OPENSTEER_MOBILE_BUILD_NUMBER=N pnpm --filter @opensteer/mobile prebuild:ios:release\n" +
        "Stamps the root package.json in a clean full-history checkout, generates ios/ and installs pods. No signing or upload.",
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
  execFileSync("pod", ["install"], { cwd: path.join(cwd, "ios"), env, stdio: "inherit" });
}
