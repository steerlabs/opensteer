import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { iosReleaseEnv, writeXcodeReleaseEnv } from "../scripts/prepare-ios-release.js";

const preview = Object.freeze({
  OPENSTEER_MOBILE_BUILD_NUMBER: "7",
  OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: "/missing/android-only.json",
  EXPO_NO_CLIENT_ENV_VARS: "1",
  EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "http://localhost:3000",
  EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: "https://preview.example",
  EXPO_PUBLIC_OPENSTEER_MOCK: "1",
  EXPO_PUBLIC_OPENSTEER_MOCK_PHONE: "away",
  EXPO_PUBLIC_OPENSTEER_MOCK_NEW_SCENE: "1",
  EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE: "preview",
  SKIP_BUNDLING: "1",
  RCT_USE_RN_DEP: "1",
  RCT_USE_PREBUILT_RNCORE: "1",
});

it("uses production origins and builds React Native from source even in a preview shell", () => {
  const result = iosReleaseEnv(Object.freeze({ ...preview, PATH: "/bin" }));
  expect(result).toStrictEqual({
    OPENSTEER_MOBILE_BUILD_NUMBER: "7",
    EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "https://accounts.opensteer.com",
    EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: "https://app.opensteer.com",
    CI: "1",
    LANG: "en_US.UTF-8",
    EXPO_NO_DOTENV: "1",
    RCT_USE_RN_DEP: "0",
    RCT_USE_PREBUILT_RNCORE: "0",
    PATH: "/bin",
  });
});

it.skipIf(process.platform === "win32")(
  "applies the release settings when Xcode bundles later",
  () => {
    const ios = mkdtempSync(join(tmpdir(), "opensteer-xcode-"));
    try {
      const file = join(ios, ".xcode.env.local");
      writeFileSync(file, "export NODE_BINARY=/local/node\n");
      writeXcodeReleaseEnv(ios, "41");
      writeXcodeReleaseEnv(ios, "42");
      expect(readFileSync(file, "utf8").match(/# Opensteer release\n/gu)).toHaveLength(1);

      const bundle = (configuration: string, env: NodeJS.ProcessEnv) => {
        // The Expo bundle phase sources the local file twice.
        const output = execFileSync(
          "/bin/bash",
          ["-ec", 'source "$1"; source "$1"; /usr/bin/env', "xcode", file],
          {
            env: { ...env, CONFIGURATION: configuration },
            encoding: "utf8",
          },
        );
        return Object.fromEntries(
          output
            .split("\n")
            .filter((line) =>
              /^(?:NODE_BINARY|OPENSTEER_|EXPO_|SKIP_BUNDLING|RCT_|LANG=|CI=)/u.test(line),
            )
            .map((line) => line.split("=")),
        );
      };
      const expected = {
        NODE_BINARY: "/local/node",
        ...iosReleaseEnv({ OPENSTEER_MOBILE_BUILD_NUMBER: "42" }),
      };
      expect(bundle("Release", {})).toStrictEqual(expected);
      expect(bundle("Release", preview)).toStrictEqual(expected);
      expect(bundle("Debug", preview)).toStrictEqual({ NODE_BINARY: "/local/node", ...preview });
    } finally {
      rmSync(ios, { recursive: true, force: true });
    }
  },
);

it.each([undefined, "", "0", "01", "-1", "1.5", " 1", "1\n", "private-value"])(
  "refuses invalid build numbers before invoking build tools (case %#)",
  (build) => {
    expect(() => iosReleaseEnv({ OPENSTEER_MOBILE_BUILD_NUMBER: build })).toThrow(
      /^OPENSTEER_MOBILE_BUILD_NUMBER must be a positive whole number$/u,
    );
  },
);
