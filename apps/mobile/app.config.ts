import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
const applicationId = "com.opensteer.mobile";
const photosPermission =
  "Agents you allow can read photo and album details while Opensteer is open. They cannot view, change or delete your photos. Photos you choose to attach are shared separately.";
// One sentence for every library that links camera APIs. Scanning the code a
// computer shows is the only thing that opens the camera.
const cameraPermission = "Opensteer uses the camera to scan the code shown on your computer.";
const motionPermission =
  "Opensteer does not collect motion or fitness data. Its animation library includes motion APIs.";

/**
 * The App Store binds a listing to its bundle ID for good, and Opensteer's listing
 * uses this one. It is not the application id: that names the OAuth and deep-link
 * scheme, which released Hosts register and which the desktop's scheme cannot share.
 */
const iosBundleIdentifier = "com.opensteer.opensteer";

// Expo evaluates this configuration before native project generation. Both pods
// compile the same catalog-derived contracts; generation cannot be optional.
execFileSync("pnpm", ["exec", "tsx", "../../scripts/generate-apple-data-contracts.ts"], {
  cwd: new URL(".", import.meta.url),
  stdio: "inherit",
});

const release = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { readonly version: string };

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

/** App Store Connect refuses a second upload that reuses a version's build number. */
const iosBuildNumber = z
  .string()
  .regex(/^[1-9][0-9]*$/u, "OPENSTEER_MOBILE_BUILD_NUMBER must be a positive whole number")
  .optional()
  .parse(process.env.OPENSTEER_MOBILE_BUILD_NUMBER);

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

const config: ExpoConfig = {
  name: "Opensteer",
  slug: "opensteer",
  platforms: ["ios", "android"],
  version: release.version,
  // The private-use scheme the two OAuth callbacks are registered under. The
  // operating system hands it to exactly one installed build, which is the
  // whole of a native client's redirect security.
  scheme: applicationId,
  orientation: "default",
  icon: "./assets/icon.png",
  // Dark only. There is no light palette to switch to, so offering the choice
  // would be a setting that does nothing.
  userInterfaceStyle: "dark",
  backgroundColor: "#080808",
  // There is no `newArchEnabled` here because SDK 58 has no other architecture:
  // React Native 0.86 dropped the legacy renderer, so the flag was removed from
  // the config type along with it.
  assetBundlePatterns: ["**/*"],
  // The attached Home is this app's update server for its own mobile UI (the Expo Updates
  // protocol at `/v1/ui/mobile/expo`). The embedded bundle is the stock UI, and there is no Expo
  // server: `src/platform/home-ui-updates.ts` points expo-updates at the Home with
  // `setUpdateURLAndRequestHeadersOverride`, which needs `disableAntiBrickingMeasures`. The URL
  // below is only the build-time value that override replaces, and what a phone with no custom
  // interface asks at each launch. Loopback port 1 is refused at once on every network: nothing on
  // a phone listens there (an app cannot bind below 1024), and no request leaves the phone. A
  // name, even `.invalid`, would be looked up, and a captive portal that answers every lookup
  // could hold the check for expo-updates' whole timeout (60 s on iOS, 10 s + 10 s on Android).
  // The launch itself never waits for it (the embedded update is launchable), but the
  // `checkForUpdateAsync` that follows a Home queues behind it.
  //
  // expo-updates asks the Home itself at every launch (`ON_LOAD`) and launches what it already
  // holds without waiting (`fallbackToCacheTimeout: 0`). That native check is how a phone hears
  // the Home went back to the standard interface, or no longer knows it, whatever the running
  // build's JavaScript does; it applies from the next launch.
  //
  // The runtime version is the fingerprint of everything native, so a build can only run on
  // the binary it was built for. `apps/runner/agent-skills/skills/tasks/references/customize-mobile.md`
  // gives the command an agent runs to compute the same value from its checkout;
  // `fingerprint.config.cjs` keeps that value the same with or without a native build.
  runtimeVersion: { policy: "fingerprint" },
  updates: {
    url: "https://127.0.0.1:1/v1/ui/mobile/expo",
    checkAutomatically: "ON_LOAD",
    fallbackToCacheTimeout: 0,
    disableAntiBrickingMeasures: true,
  },
  ios: {
    bundleIdentifier: iosBundleIdentifier,
    ...(iosBuildNumber === undefined ? {} : { buildNumber: iosBuildNumber }),
    supportsTablet: true,
    // Resizing shares one navigation history and draft owner across device poses.
    infoPlist: {
      NSCameraUsageDescription: cameraPermission,
      NSLocalNetworkUsageDescription:
        "Opensteer uses the local network to connect to your computer.",
      NSMotionUsageDescription: motionPermission,
      NSMicrophoneUsageDescription:
        "Opensteer uses the microphone while you dictate a message or talk to Opensteer.",
      NSCalendarsFullAccessUsageDescription:
        "Agents you allow can read your calendar, and change it if you let them, while Opensteer is open.",
      NSRemindersFullAccessUsageDescription:
        "Agents you allow can read your reminders, and change them if you let them, while Opensteer is open.",
      NSContactsUsageDescription:
        "Agents you allow can find people in your contacts while Opensteer is open.",
      NSLocationWhenInUseUsageDescription:
        "Agents you allow can read your current location while Opensteer is open.",
      NSPhotoLibraryUsageDescription: photosPermission,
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
  extra: { androidPushConfigured },
  android: {
    package: applicationId,
    // WebRTC's plugin requests video/overlay/Bluetooth permissions indiscriminately.
    // Audio uses OS media routing and never discovers or selects Bluetooth devices.
    // Codes are scanned by Google's code scanner in Play services, which needs no
    // camera permission of this app's, so expo-camera's CAMERA is removed too.
    blockedPermissions: [
      "android.permission.CAMERA",
      "android.permission.BLUETOOTH",
      "android.permission.BLUETOOTH_ADMIN",
      "android.permission.BLUETOOTH_CONNECT",
      "android.permission.SYSTEM_ALERT_WINDOW",
    ],
    ...(androidPushConfigured ? { googleServicesFile } : {}),
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-icon.png",
      backgroundColor: "#080808",
      // There is no `newArchEnabled` here because SDK 58 has no other architecture:
      // React Native 0.86 dropped the legacy renderer, so the flag was removed from
      // the config type along with it.
    },
  },
  plugins: [
    "./plugins/with-voice.cjs",
    "./plugins/with-single-url-scheme.cjs",
    "expo-secure-store",
    [
      "expo-local-authentication",
      { faceIDPermission: "Opensteer uses Face ID to confirm using your saved logins and cards." },
    ],
    ["@config-plugins/react-native-webrtc", { cameraPermission }],
    // Listed so prebuild does not apply it with defaults. The microphone is
    // WebRTC's to declare; the camera is only the system code scanner's.
    ["expo-camera", { cameraPermission, recordAudioAndroid: false }],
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
    [
      "expo-splash-screen",
      {
        backgroundColor: "#080808",
        // There is no `newArchEnabled` here because SDK 58 has no other architecture:
        // React Native 0.86 dropped the legacy renderer, so the flag was removed from
        // the config type along with it.
        image: "./assets/splash-icon.png",
        imageWidth: 160,
      },
    ],
  ],
};

export default config;
