import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExpoConfig } from "expo/config";
import { z } from "zod";

/**
 * This file is the whole native project: `ios/` and `android/` are generated
 * from it by `expo prebuild` and are not tracked. Anything a native build needs
 * belongs here rather than in a checked-in Xcode or Gradle edit.
 *
 * Node's filesystem is build-time only; nothing here reaches the bundle. Expo
 * loads this file through Node, which cannot follow the workspace's NodeNext
 * `./x.js` specifiers, so the application id is spelled out rather than
 * imported from `@opensteer/core`. `tests/mobile-application-id.test.ts` pins
 * the two to each other, and to the OAuth callbacks whose private-use scheme it
 * must be.
 */

/** Switches that must never reach a store build, whichever environment supplied them. */
const RELEASE_FORBIDDEN_KEYS = [
  "EXPO_PUBLIC_OPENSTEER_MOCK",
  "EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE",
  "EX_UPDATES_CUSTOM_INIT",
] as const;

/**
 * Expo overrides EAS Build sets itself while it bundles and compiles: the runtime version it
 * resolved from the fingerprint, and the job's type. A release accepts only those shapes, and checks
 * the built app's and the published update's runtime against its own fingerprint afterwards.
 */
const RELEASE_EAS_OVERRIDES: Readonly<Record<string, RegExp>> = {
  EXPO_UPDATES_FINGERPRINT_OVERRIDE: /^[0-9a-f]{40}$/,
  EXPO_UPDATES_WORKFLOW_OVERRIDE: /^managed$/,
};

/**
 * A release (`scripts/mobile-ios-release.ts`) names every variable it decided in
 * `OPENSTEER_MOBILE_RELEASE_EXPECT`, with null for one it decided must be unset. `eas build` and
 * `eas update` load the EAS environment's variables into the same process, so this refuses one that
 * overrode a release's decision, switched on a mock, or set an Expo override EAS Build would not, before it can reach a
 * fingerprint or a bundle.
 */
function assertReleaseEnvironment(): void {
  const raw = process.env.OPENSTEER_MOBILE_RELEASE_EXPECT;
  if (raw === undefined) return;
  const expected = z.record(z.string(), z.string().nullable()).parse(JSON.parse(raw));
  for (const [key, value] of Object.entries(expected)) {
    const actual = process.env[key] ?? null;
    if (actual !== value) {
      throw new Error(
        `This release decided ${key}=${value ?? "(unset)"}, but the build sees ${actual ?? "(unset)"}: check the EAS environment's variables.`,
      );
    }
  }
  const forbidden = Object.keys(process.env).filter(
    (key) =>
      (RELEASE_FORBIDDEN_KEYS as readonly string[]).includes(key) ||
      key.startsWith("EXPO_PUBLIC_OPENSTEER_MOCK_"),
  );
  for (const [key, shape] of Object.entries(RELEASE_EAS_OVERRIDES)) {
    const value = process.env[key];
    if (value !== undefined && !shape.test(value)) forbidden.push(key);
  }
  if (forbidden.length > 0) {
    throw new Error(
      `A release refuses ${forbidden.join(", ")}: check the EAS environment's variables.`,
    );
  }
}

// First, before anything below reads the environment.
assertReleaseEnvironment();
const applicationId = "com.opensteer.mobile";
const photosPermission =
  "Agents you allow can read photo and album details while Opensteer is open. They cannot view, change or delete your photos. Photos you choose to attach are shared separately.";
// iOS shows this sentence for both uses: Camera on a message's `+`, and a website open in the phone's
// browser that asks to (a photo to upload, a video call), which asks the person again for each site.
// Every config plugin that writes the same key is given this one.
const cameraPermission =
  "Opensteer uses the camera to take photos for your messages. Websites you open can use it only when you let them.";
const microphonePermission =
  "Opensteer uses the microphone while you dictate a message or talk to Opensteer.";
// Saving an image from a conversation or a website (the share sheet's Save Image, a page's Add to
// Photos) adds it to the library.
const photosAddPermission = "Opensteer saves photos you choose to download to your Photo Library.";
const motionPermission =
  "Opensteer does not collect motion or fitness data. Its animation library includes motion APIs.";

/**
 * The App Store binds a listing to its bundle ID for good, and Opensteer's listing
 * uses this one. It is not the application id: that names the OAuth and deep-link
 * scheme, which released Hosts register and which the desktop's scheme cannot share.
 */
const iosBundleIdentifier = "com.opensteer.opensteer";

const mobileRoot = path.dirname(fileURLToPath(import.meta.url));

// Expo evaluates this configuration before native project generation and during Xcode
// `expo-updates` resource builds (where Xcode's PATH can omit node/pnpm). Both pods
// compile the same catalog-derived tool lists; generation cannot be optional.
const toolchainPath = [
  path.dirname(process.execPath),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  process.env.PATH ?? "",
]
  .filter(Boolean)
  .join(path.delimiter);
execFileSync("pnpm", ["exec", "tsx", "../../scripts/generate-apple-data-tools.ts"], {
  cwd: mobileRoot,
  env: { ...process.env, PATH: toolchainPath },
  stdio: "inherit",
});

const release = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { readonly version: string };

/**
 * The version a store build carries. A release is versioned from its commit (`0.1.N`, see
 * `scripts/release-version.cjs`); a release checkout stamps that into the root manifest, while CI
 * builds pass it here instead, because `eas build --local` copies the committed tree, not a stamp.
 * Expo leaves the version out of the native fingerprint, so it never decides which binaries an
 * update reaches.
 */
const appVersion =
  z
    .string()
    .regex(
      /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u,
      "OPENSTEER_MOBILE_VERSION must be X.Y.Z",
    )
    .optional()
    .parse(process.env.OPENSTEER_MOBILE_VERSION) ?? release.version;

/**
 * Where the Firebase configuration for this Android build is, supplied by the
 * build command.
 *
 * Expo's push token on Android is an FCM token, and FCM needs the sender the
 * `google-services.json` names. The file identifies one Firebase project and
 * is a build input, never a checked-in one: a repository that carried it would
 * bind every build anyone makes to one project's sender. A build made without
 * it is a real, honest build — it simply cannot be sent to, and the app's
 * Notifications settings says exactly that instead of asking the operating
 * system for a token that cannot exist.
 *
 * Absent and unusable are different answers, so both are decided here rather
 * than by a native build failing hours later: a variable that is set must name
 * a file that exists, and anything else stops the configuration with the reason.
 */
const GoogleServicesFileSchema = z
  .string()
  .trim()
  .min(1, "it is empty")
  .max(4_096, "it is too long to be a path")
  .refine((path) => existsSync(path), { error: "no file exists at that path" });

const googleServicesFile = readGoogleServicesFile();
const androidPushConfigured = googleServicesFile !== undefined;

const EasProjectIdSchema = z.string().trim().uuid("must be an EAS project UUID");

const UpdatesCertificateFileSchema = z
  .string()
  .trim()
  .min(1, "it is empty")
  .max(4_096, "it is too long to be a path");

interface MobileUpdatesConfiguration {
  readonly projectId: string;
  /** The update-signing certificate, relative to this directory. */
  readonly certificateFile?: string;
}

/**
 * OTA updates (EAS Update) are on exactly when a build names its EAS project, so local and
 * open-source builds, which name none, never call Expo. Store builds name it, and may add the
 * public certificate updates must be signed with (`scripts/mobile-ios-release.ts` checks it).
 *
 * Which audience a build serves is not decided here. EAS Build writes the build profile's channel
 * into the built app, so the channel never reaches the native fingerprint: the fingerprint decides
 * only which binaries an update is compatible with, and the channel only who is offered it.
 */
function readMobileUpdatesConfiguration(): MobileUpdatesConfiguration | undefined {
  const rawProjectId = process.env.OPENSTEER_MOBILE_EAS_PROJECT_ID;
  const rawCertificate = process.env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE;
  if (rawProjectId === undefined) {
    if (rawCertificate !== undefined) {
      throw new Error(
        "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE requires OPENSTEER_MOBILE_EAS_PROJECT_ID.",
      );
    }
    return undefined;
  }
  const projectId = EasProjectIdSchema.safeParse(rawProjectId);
  if (!projectId.success) {
    throw new Error(
      `OPENSTEER_MOBILE_EAS_PROJECT_ID ${projectId.error.issues[0]?.message ?? "is invalid"}.`,
    );
  }
  if (rawCertificate === undefined) return { projectId: projectId.data };

  const certificate = UpdatesCertificateFileSchema.safeParse(rawCertificate);
  if (!certificate.success) {
    throw new Error(
      `OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must name a PEM signing certificate: ${
        certificate.error.issues[0]?.message ?? "it is not a usable path"
      }.`,
    );
  }
  const resolved = path.resolve(mobileRoot, certificate.data);
  const relative = path.relative(mobileRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must be inside apps/mobile.");
  }
  if (!existsSync(resolved)) {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must name a PEM signing certificate: no file exists at that path.",
    );
  }
  return {
    projectId: projectId.data,
    certificateFile: `./${relative.split(path.sep).join("/")}`,
  };
}

const mobileUpdates = readMobileUpdatesConfiguration();

function readGoogleServicesFile(): string | undefined {
  const supplied = process.env.OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE;
  if (supplied === undefined) return undefined;
  const parsed = GoogleServicesFileSchema.safeParse(supplied);
  if (parsed.success) return parsed.data;
  throw new Error(
    `OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE must name this Android build's google-services.json: ${
      parsed.error.issues[0]?.message ?? "it is not a usable path"
    }.`,
  );
}

// Matches `color.background` in `src/theme.ts` so native launch, window, and
// adaptive icon surfaces match the app with no flash between frames.
const launchBackgroundColor = "#080808";

const config: ExpoConfig = {
  name: "Opensteer",
  // The Expo organization that owns the EAS project. EAS checks it against the project, and a
  // robot token (the release workflow's EXPO_TOKEN) has no personal account to fall back on.
  owner: "opensteer",
  slug: "opensteer",
  platforms: ["ios", "android"],
  version: appVersion,
  // Store builds use Expo fingerprinting so an update reaches only binaries with matching native
  // modules, plugins, patches and pods; local builds use appVersion to keep Metro starts fast.
  runtimeVersion: {
    policy: mobileUpdates ? "fingerprint" : "appVersion",
  },
  updates: mobileUpdates
    ? {
        enabled: true,
        url: `https://u.expo.dev/${mobileUpdates.projectId}`,
        checkAutomatically: "ON_LOAD",
        fallbackToCacheTimeout: 0,
        ...(mobileUpdates.certificateFile === undefined
          ? {}
          : {
              codeSigningCertificate: mobileUpdates.certificateFile,
              codeSigningMetadata: {
                keyid: "main",
                alg: "rsa-v1_5-sha256",
              },
            }),
      }
    : {
        enabled: false,
      },
  // The private-use scheme the two OAuth callbacks are registered under. The
  // operating system hands it to exactly one installed build, which is the
  // whole of a native client's redirect security.
  scheme: applicationId,
  orientation: "default",
  icon: "./assets/icon.png",
  // Dark only. There is no light palette to switch to, so offering the choice
  // would be a setting that does nothing.
  userInterfaceStyle: "dark",
  backgroundColor: launchBackgroundColor,
  // There is no `newArchEnabled` here because SDK 58 has no other architecture:
  // React Native 0.86 dropped the legacy renderer, so the flag was removed from
  // the config type along with it.
  assetBundlePatterns: ["**/*"],
  ios: {
    bundleIdentifier: iosBundleIdentifier,
    supportsTablet: true,
    // Export compliance: only the encryption iOS and standard protocols provide (HTTPS, WebRTC's
    // DTLS-SRTP, CryptoKit), so App Store Connect needs no answer for each build.
    config: { usesNonExemptEncryption: false },
    // Resizing shares one navigation history and draft owner across device poses.
    infoPlist: {
      // Allow UIKit view controllers to own status-bar visibility and style (needed on iPhone Duo
      // so the status-bar veil and top-band overlays coordinate cleanly with native bars).
      UIViewControllerBasedStatusBarAppearance: true,
      NSCameraUsageDescription: cameraPermission,
      NSLocalNetworkUsageDescription:
        "Opensteer uses the local network to connect to your computer.",
      NSMotionUsageDescription: motionPermission,
      NSMicrophoneUsageDescription: microphonePermission,
      NSCalendarsFullAccessUsageDescription:
        "Agents you allow can read your calendar, and change it if you let them, while Opensteer is open.",
      NSRemindersFullAccessUsageDescription:
        "Agents you allow can read your reminders, and change them if you let them, while Opensteer is open.",
      NSContactsUsageDescription:
        "Agents you allow can find people in your contacts while Opensteer is open.",
      NSLocationWhenInUseUsageDescription:
        "Agents you allow can read your current location while Opensteer is open.",
      NSPhotoLibraryUsageDescription: photosPermission,
      NSPhotoLibraryAddUsageDescription: photosAddPermission,
      PHPhotoLibraryPreventAutomaticLimitedAccessAlert: true,
      UIApplicationSceneManifest: {
        UIApplicationSupportsMultipleScenes: false,
        UISceneConfigurations: {
          UIWindowSceneSessionRoleApplication: [
            {
              UISceneConfigurationName: "Default Configuration",
              UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate",
            },
          ],
        },
      },
    },
  },
  // Read at runtime through `expo-constants`. `googleServicesFile` itself is a
  // prebuild input and does not survive into the manifest, so whether this
  // build has Android push credentials has to be stated as a fact of its own.
  extra: {
    androidPushConfigured,
    ...(mobileUpdates
      ? {
          eas: {
            projectId: mobileUpdates.projectId,
            // EAS signs targets it can see, and `plugins/with-notification-preview.cjs` adds this
            // one only at prebuild, so EAS is told about it here to make its provisioning profile.
            build: {
              experimental: {
                ios: {
                  appExtensions: [
                    {
                      targetName: "OpensteerNotificationService",
                      bundleIdentifier: `${iosBundleIdentifier}.NotificationService`,
                      entitlements: {
                        "com.apple.security.application-groups": [
                          "group.com.opensteer.mobile.notifications",
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }
      : {}),
  },
  android: {
    package: applicationId,
    // WebRTC's plugin requests video/overlay/Bluetooth permissions indiscriminately.
    // Audio uses OS media routing and never discovers or selects Bluetooth devices.
    blockedPermissions: [
      "android.permission.BLUETOOTH",
      "android.permission.BLUETOOTH_ADMIN",
      "android.permission.BLUETOOTH_CONNECT",
      "android.permission.SYSTEM_ALERT_WINDOW",
    ],
    ...(androidPushConfigured ? { googleServicesFile } : {}),
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-icon.png",
      backgroundColor: launchBackgroundColor,
      // There is no `newArchEnabled` here because SDK 58 has no other architecture:
      // React Native 0.86 dropped the legacy renderer, so the flag was removed from
      // the config type along with it.
    },
  },
  plugins: [
    "./plugins/with-voice.cjs",
    "./plugins/with-android-voice-audio.cjs",
    "./plugins/with-android-gradle-heap.cjs",
    "./plugins/with-android-modern-alert-dialog.cjs",
    "./plugins/with-android-input-background.cjs",
    "./plugins/with-single-url-scheme.cjs",
    // Checkpoints live in filesDir. SecureStore's sharedpref-only rules exclude that
    // directory from both cloud backups and device transfers on Android.
    ["expo-secure-store", { configureAndroidBackup: true }],
    [
      "expo-local-authentication",
      { faceIDPermission: "Opensteer uses Face ID when your Home asks you to confirm a change." },
    ],
    ["@config-plugins/react-native-webrtc", { cameraPermission }],
    "./plugins/with-apple-data.cjs",
    "./plugins/with-dictation.cjs",
    "./plugins/with-notification-preview.cjs",
    "expo-web-browser",
    // The one display face, Fraunces, as the web sets its titles. Embedded at prebuild: iOS lists
    // it in UIAppFonts and copies it into the bundle; Android gets a "Fraunces" font family. Both
    // resolve `fontFamily: "Fraunces"` at weight 500 (`type.hero` in `src/theme.ts`); a build
    // without it draws the system face instead.
    [
      "expo-font",
      {
        ios: { fonts: ["./assets/fonts/Fraunces-Medium.ttf"] },
        android: {
          fonts: [
            {
              fontFamily: "Fraunces",
              fontDefinitions: [{ path: "./assets/fonts/Fraunces-Medium.ttf", weight: 500 }],
            },
          ],
        },
      },
    ],
    [
      "expo-image-picker",
      {
        photosPermission,
        cameraPermission,
      },
    ],
    // Photos only: no barcode scanner, which would bring ML Kit to Android. It writes the
    // microphone's sentence too, over the one above unless it is given it.
    [
      "expo-camera",
      {
        barcodeScannerEnabled: false,
        cameraPermission,
        microphonePermission,
        recordAudioAndroid: false,
      },
    ],
    "./plugins/with-android-camera.cjs",
    [
      "expo-notifications",
      {
        // Android draws the silhouette of this file's alpha channel and paints
        // it in `color`; the mark is generated flat white by
        // `scripts/generate-app-icons.mjs` for exactly that reason. iOS uses
        // the application icon and takes neither.
        color: "#e6beb0",
        icon: "./assets/notification-icon.png",
      },
    ],
    // Registered before `expo-splash-screen` so its storyboard mod runs after
    // `expo-splash-screen` removes the image and before the base mod writes XML.
    ["./plugins/with-seamless-launch.cjs", { backgroundColor: launchBackgroundColor }],
    [
      "expo-splash-screen",
      {
        // Keep the native launch surface matched to `color.background` with no
        // separate branded logo step so the app opens straight into its screen.
        backgroundColor: launchBackgroundColor,
      },
    ],
  ],
};

export default config;
