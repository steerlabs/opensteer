/**
 * Which jobs of a full CI run on main gate a Stable desktop promotion (release-plan.mjs).
 * A release is gated by what it ships, which is what release.yml publishes: the signed Mac
 * app and the signed Windows x64 installer, with the personal Host, Runner, web client,
 * browser extension, native helpers and signed Agent Phone APK they bundle; and the Account
 * image.
 *
 * Every ci.yml job but Check is in exactly one list; ci-release-gate.test.mjs fails
 * otherwise. A job that does not gate still runs in every full run and still turns its run
 * and Check red; it only does not hold a release that contains nothing it tests. When a
 * release publishes an artifact for its platform, move it to `releaseGating`.
 */
export const releaseGating = {
  changes: "Plans every other job; a full run must select them all.",
  lint: "Formatting, lint, quarantine expiry and compatibility with supported apps and Homes.",
  "build-types": "Typechecks every package the release builds.",
  build: "Builds the packages in the Mac app and the Account image.",
  tests: "Unit tests of the Host, Runner, web client and Account.",
  integration: "The personal Host and Account against PostgreSQL.",
  "native-mac": "The Mac app's native helpers, release-native proof and Darwin-only files.",
  android: "The Agent Phone APK the Mac and Windows apps bundle.",
  "browser-journeys": "The web client and the bundled browser extension in real Chromium.",
  "electron-contract":
    "Real Electron: capture service lifecycle, update network, and startup without a ready keychain.",
  "native-windows": "The Windows app's Go helpers and Windows-real files, run as a standard user.",
};
export const notReleaseGating = {};
/**
 * Check verifies every job, so a red non-gating job turns it red. This step of Check runs
 * the same verification (plan, results, inventories, lock order) for the gating jobs only.
 */
export const releaseGateStep = "Verify release-gating jobs";
