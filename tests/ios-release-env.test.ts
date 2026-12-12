import { expect, it } from "vitest";
import { iosReleaseEnv } from "../scripts/prepare-ios-release.js";

it("uses production origins and builds React Native from source even in a preview shell", () => {
  const shell = Object.freeze({
    OPENSTEER_MOBILE_BUILD_NUMBER: "42",
    OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: "/missing/android-only.json",
    EXPO_NO_CLIENT_ENV_VARS: "1",
    EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "http://localhost:3000",
    EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: "https://preview.example",
    EXPO_PUBLIC_OPENSTEER_MOCK: "1",
    EXPO_PUBLIC_OPENSTEER_MOCK_PHONE: "away",
    EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE: "preview",
    RCT_USE_RN_DEP: "1",
    RCT_USE_PREBUILT_RNCORE: "1",
    PATH: "/bin",
  });
  const result = iosReleaseEnv(shell);
  expect(result).toStrictEqual({
    OPENSTEER_MOBILE_BUILD_NUMBER: "42",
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

it.each([undefined, "", "0", "01", "-1", "1.5", " 1", "1\n", "private-value"])(
  "refuses invalid build numbers before invoking build tools (case %#)",
  (build) => {
    expect(() => iosReleaseEnv({ OPENSTEER_MOBILE_BUILD_NUMBER: build })).toThrow(
      /^OPENSTEER_MOBILE_BUILD_NUMBER must be a positive whole number$/u,
    );
  },
);
