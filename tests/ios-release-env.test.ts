import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { iosReleaseEnv, writeXcodeReleaseEnv } from "../scripts/prepare-ios-release.ts";

const projectId = "11111111-1111-4111-8111-111111111111";

const preview = Object.freeze({
  OPENSTEER_MOBILE_BUILD_NUMBER: "7",
  OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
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
  __EXPO_ENV_LOADED: "1",
  EXPO_UPDATES_FINGERPRINT_OVERRIDE: "deadbeef",
  EXPO_UPDATES_WORKFLOW_OVERRIDE: "generic",
  EX_UPDATES_CUSTOM_INIT: "1",
});

it("uses production origins, OTA defaults, strips Expo overrides, and builds React Native from source even in a preview shell", () => {
  const result = iosReleaseEnv(Object.freeze({ ...preview, PATH: "/bin" }));
  expect(result).toStrictEqual({
    OPENSTEER_MOBILE_BUILD_NUMBER: "7",
    OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
    OPENSTEER_MOBILE_UPDATES_CHANNEL: "production",
    OPENSTEER_MOBILE_UPDATES_ENABLED: "1",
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

it("supports explicitly opting out of OTA updates and strips stale OTA variables", () => {
  const result = iosReleaseEnv(
    Object.freeze({
      ...preview,
      OPENSTEER_MOBILE_UPDATES_ENABLED: "0",
      OPENSTEER_MOBILE_UPDATES_CHANNEL: "staging",
      PATH: "/bin",
    }),
  );
  expect(result).toStrictEqual({
    OPENSTEER_MOBILE_BUILD_NUMBER: "7",
    OPENSTEER_MOBILE_UPDATES_ENABLED: "0",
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

it("requires an EAS project UUID unless OTA updates are explicitly disabled", () => {
  expect(() => iosReleaseEnv({ OPENSTEER_MOBILE_BUILD_NUMBER: "7" })).toThrow(
    /OPENSTEER_MOBILE_EAS_PROJECT_ID/u,
  );
  expect(() =>
    iosReleaseEnv({
      OPENSTEER_MOBILE_BUILD_NUMBER: "7",
      OPENSTEER_MOBILE_EAS_PROJECT_ID: "not-a-uuid",
    }),
  ).toThrow(/EAS project UUID/u);
});

it.skipIf(process.platform === "win32")(
  "applies release settings, NODE_BINARY PATH, and OTA env when Xcode bundles and fingerprints later",
  () => {
    const ios = mkdtempSync(join(tmpdir(), "opensteer-xcode-"));
    try {
      const file = join(ios, ".xcode.env.local");
      // Also verify writing into a fresh ios/ directory (after --clean) populates NODE_BINARY.
      writeXcodeReleaseEnv(
        ios,
        {
          OPENSTEER_MOBILE_BUILD_NUMBER: "41",
          OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
        },
        undefined,
        "/custom/fnm/bin/node",
      );
      expect(readFileSync(file, "utf8")).toContain("export NODE_BINARY='/custom/fnm/bin/node'");

      writeFileSync(file, "export NODE_BINARY=/local/bin/node\n");
      writeXcodeReleaseEnv(ios, {
        OPENSTEER_MOBILE_BUILD_NUMBER: "41",
        OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      });
      writeXcodeReleaseEnv(ios, {
        OPENSTEER_MOBILE_BUILD_NUMBER: "42",
        OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      });
      expect(readFileSync(file, "utf8").match(/# Opensteer release\n/gu)).toHaveLength(1);

      const bundle = (configuration: string, env: NodeJS.ProcessEnv) => {
        // The Expo bundle phase sources the local file twice.
        const output = execFileSync(
          "/bin/bash",
          ["-ec", 'source "$1"; source "$1"; /usr/bin/env', "xcode", file],
          {
            env: { PATH: "/usr/bin:/bin", ...env, CONFIGURATION: configuration },
            encoding: "utf8",
          },
        );
        return Object.fromEntries(
          output
            .split("\n")
            .filter((line) =>
              /^(?:NODE_BINARY|OPENSTEER_|EXPO_|__EXPO_ENV_LOADED|EX_UPDATES_|SKIP_BUNDLING|RCT_|LANG=|CI=|PATH=)/u.test(
                line,
              ),
            )
            .map((line) => {
              const eq = line.indexOf("=");
              return [line.slice(0, eq), line.slice(eq + 1)];
            }),
        );
      };
      const expected = {
        NODE_BINARY: "/local/bin/node",
        ...iosReleaseEnv({
          OPENSTEER_MOBILE_BUILD_NUMBER: "42",
          OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
        }),
      };
      const releaseFromClean = bundle("Release", {});
      expect(
        releaseFromClean["PATH"]?.startsWith("/local/bin:/opt/homebrew/bin:/usr/local/bin:"),
      ).toBe(true);
      const { PATH: _p1, ...releaseCleanRest } = releaseFromClean;
      expect(releaseCleanRest).toStrictEqual(expected);

      const releaseFromPreview = bundle("Release", preview);
      const { PATH: _p2, ...releasePreviewRest } = releaseFromPreview;
      expect(releasePreviewRest).toStrictEqual(expected);

      const debugFromPreview = bundle("Debug", preview);
      expect(debugFromPreview).toStrictEqual({
        PATH: "/usr/bin:/bin",
        NODE_BINARY: "/local/bin/node",
        ...preview,
      });
    } finally {
      rmSync(ios, { recursive: true, force: true });
    }
  },
);

it.each([undefined, "", "0", "01", "-1", "1.5", " 1", "1\n", "private-value"])(
  "refuses invalid build numbers before invoking build tools (case %#)",
  (build) => {
    expect(() =>
      iosReleaseEnv({
        OPENSTEER_MOBILE_BUILD_NUMBER: build,
        OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      }),
    ).toThrow(/^OPENSTEER_MOBILE_BUILD_NUMBER must be a positive whole number$/u);
  },
);
