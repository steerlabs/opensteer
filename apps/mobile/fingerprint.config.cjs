// @ts-check
const { existsSync, readFileSync } = require("node:fs");
const path = require("node:path");

const pkg = JSON.parse(readFileSync(path.join(__dirname, "package.json"), "utf8"));

/** @type {Array<Record<string, unknown>>} */
const extraSources = [
  // Added by ./plugins/with-dictation.cjs as a local pod with no JS module, so Expo/RN
  // autolinking does not discover it automatically.
  {
    type: "dir",
    filePath: "../../packages/apple-dictation/Sources",
    reasons: ["OpensteerDictation"],
  },
  {
    type: "file",
    filePath: "../../packages/apple-dictation/OpensteerDictation.podspec",
    reasons: ["OpensteerDictation"],
  },
  // PhoneBrowser.podspec compiles these inputs into modules/phone-browser/ios/Generated/AgentHelper.swift
  // during `pod install` and Xcode builds. Hash the inputs here and ignore the generated output so
  // pre-pod and post-pod checkouts produce identical fingerprints.
  {
    type: "file",
    filePath: "src/phone-browser/agent-helper/build.mjs",
    reasons: ["PhoneBrowserAgentHelper"],
  },
  {
    type: "file",
    filePath: "src/phone-browser/agent-helper/entry.ts",
    reasons: ["PhoneBrowserAgentHelper"],
  },
  {
    type: "file",
    filePath: "src/phone-browser/agent-helper/helper.ts",
    reasons: ["PhoneBrowserAgentHelper"],
  },
  // Controls which native features react-native-enriched-markdown compiles into its pod.
  {
    type: "contents",
    id: "enriched-markdown",
    contents: JSON.stringify(pkg["enriched-markdown"] ?? null),
    reasons: ["nativeMarkdownConfiguration"],
  },
];

// Hash the PEM contents (not the local path) so rotating the signing certificate always
// creates a distinct runtime fingerprint while identical certs at different paths match.
const certEnv = process.env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE?.trim();
if (certEnv && process.env.OPENSTEER_MOBILE_EAS_PROJECT_ID?.trim()) {
  const certPath = path.resolve(__dirname, certEnv);
  if (existsSync(certPath)) {
    extraSources.push({
      type: "contents",
      id: "updateSigningCertificate",
      contents: readFileSync(certPath, "utf8").replace(/\r\n/g, "\n").trim(),
      reasons: ["updateSigningCertificate"],
    });
  }
}

// Expo hashes the whole plugin list even when generating a single-platform runtime.
// Prefer the command's target, including when EAS invokes expo-updates as a child.
function targetPlatform() {
  const args = process.argv.slice(1);
  const flag = args.findIndex((arg) => /^(?:--platform|-p)(?:=|$)/u.test(arg));
  if (flag >= 0) return args[flag]?.split("=")[1] ?? args[flag + 1];
  const platform = process.env.OPENSTEER_MOBILE_PLATFORM || process.env.EAS_BUILD_PLATFORM;
  if (platform) return platform;
  // Older wrappers pinned the profile without naming a platform.
  const expected = process.env.OPENSTEER_MOBILE_RELEASE_EXPECT;
  if (!expected) return undefined;
  return Object.hasOwn(JSON.parse(expected), "ORG_GRADLE_PROJECT_reactNativeArchitectures")
    ? "android"
    : "ios";
}
const iosRelease = targetPlatform() === "ios";

/** @type {import('@expo/fingerprint').Config} */
module.exports = {
  // Hash actual native dependency files so root pnpm patches (e.g. react-native-screens,
  // expo-notifications, expo-symbols, react-native-webrtc) always move the fingerprint.
  nativeModuleSourceType: "files",
  extraSources,
  // The fingerprint decides which binaries an update is compatible with, never who is offered it.
  // So the expo config is hashed without its update request headers, where a channel would sit
  // (EAS Build writes the channel into the built app instead), and without the certificate's
  // path, because `extraSources` above already hashes the certificate's normalized PEM bytes.
  fileHookTransform(source, chunk) {
    // Expo hashes package scripts. The Android inspection command changes neither
    // binary and must not invalidate the existing iOS runtime.
    if (source.type === "contents" && source.id === "packageJson:scripts" && chunk != null) {
      const scripts = JSON.parse(chunk.toString());
      delete scripts["fingerprint:android"];
      return JSON.stringify(scripts);
    }
    if (source.type === "contents" && source.id === "expoConfig" && chunk != null) {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const parsed = JSON.parse(text);
      if (iosRelease && Array.isArray(parsed.plugins)) {
        parsed.plugins = parsed.plugins.filter((entry) => {
          const name = Array.isArray(entry) ? entry[0] : entry;
          return !/^\.\/plugins\/with-android-[^/]+\.cjs$/u.test(name);
        });
      }
      if (parsed?.updates?.requestHeaders || parsed?.updates?.codeSigningCertificate) {
        delete parsed.updates.requestHeaders;
        if (parsed.updates.codeSigningCertificate) {
          parsed.updates.codeSigningCertificate = "<certificate>";
        }
      }
      return JSON.stringify(parsed);
    }
    return chunk;
  },
  ignorePaths: [
    ...(iosRelease ? ["plugins/with-android-*.cjs"] : []),
    // SwiftPM and local Gradle/native build caches inside modules and workspace packages.
    "**/.build/**/*",
    "modules/*/build/**/*",
    "modules/*/.gradle/**/*",
    "modules/*/android/build/**/*",
    "modules/*/android/src/test/**/*",
    "modules/*/android/src/androidTest/**/*",
    // Swift test suites are not compiled into the app binary.
    "modules/*/ios/Tests/**/*",
    "../../packages/apple-data/Tests/**/*",
    // Generated at pod/build time from already-hashed sources above.
    "modules/phone-browser/ios/Generated/**/*",
    "../../packages/mobile-selectable-text/ios/generated/**/*",
    "../../packages/apple-data/Sources/OpensteerAppleData/PackageResources.generated.swift",
  ],
};
