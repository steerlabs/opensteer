import { X509Certificate } from "node:crypto";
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
const applicationId = "com.opensteer.mobile";
const photosPermission =
  "Agents you allow can read photo and album details while Opensteer is open. They cannot view, change or delete your photos. Photos you choose to attach are shared separately.";
// Opensteer does not open the camera. WebRTC links camera APIs for Voice, so its
// config plugin still writes NSCameraUsageDescription and needs an honest sentence.
const cameraPermission =
  "Opensteer does not use the camera. Its voice library includes camera APIs.";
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
// compile the same catalog-derived contracts; generation cannot be optional.
const toolchainPath = [
  path.dirname(process.execPath),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  process.env.PATH ?? "",
]
  .filter(Boolean)
  .join(path.delimiter);
execFileSync("pnpm", ["exec", "tsx", "../../scripts/generate-apple-data-contracts.ts"], {
  cwd: mobileRoot,
  env: { ...process.env, PATH: toolchainPath },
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

const EasProjectIdSchema = z.string().trim().uuid("must be an EAS project UUID");

const UpdatesChannelSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u, "must be a lowercase EAS channel name");

const UpdatesEnabledSchema = z.enum(["0", "1"]);

const UpdatesCertificateFileSchema = z
  .string()
  .trim()
  .min(1, "it is empty")
  .max(4_096, "it is too long to be a path");

interface MobileUpdatesConfiguration {
  readonly enabled: boolean;
  readonly projectId?: string;
  readonly channel?: string;
  readonly certificateFile?: string;
}

const CODE_SIGNING_EKU_OID = "1.3.6.1.5.5.7.3.3";
const PRODUCTION_ACCOUNT_ORIGIN = "https://accounts.opensteer.com";
const PRODUCTION_PORTAL_ORIGIN = "https://app.opensteer.com";

function validateCodeSigningCertificatePem(pem: string): void {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(pem)) {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must not contain private-key material.",
    );
  }
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must contain a valid PEM-encoded X.509 certificate.",
    );
  }
  if (cert.publicKey.asymmetricKeyType !== "rsa") {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must use an RSA public key (rsa-v1_5-sha256).",
    );
  }
  const now = Date.now();
  if (now < cert.validFromDate.getTime() || now > cert.validToDate.getTime()) {
    throw new Error(
      `OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE is not valid at the current time (${cert.validFrom} to ${cert.validTo}).`,
    );
  }
  if (!cert.keyUsage?.includes(CODE_SIGNING_EKU_OID)) {
    throw new Error(
      `OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must include the code-signing extended key usage OID (${CODE_SIGNING_EKU_OID}).`,
    );
  }
}

function assertStrictProductionReleaseEnv(updates: MobileUpdatesConfiguration): void {
  if (process.env.OPENSTEER_MOBILE_STRICT_PRODUCTION !== "1") return;
  if (!updates.enabled) {
    throw new Error("Strict production OTA release requires OTA updates to be enabled.");
  }
  if (
    process.env.EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN !== PRODUCTION_ACCOUNT_ORIGIN ||
    process.env.EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN !== PRODUCTION_PORTAL_ORIGIN
  ) {
    throw new Error(
      "Strict production OTA release refused unexpected Account or Portal origins (check remote EAS environment variables).",
    );
  }
  if (
    process.env.EXPO_PUBLIC_OPENSTEER_MOCK !== undefined ||
    Object.keys(process.env).some((key) => key.startsWith("EXPO_PUBLIC_OPENSTEER_MOCK_"))
  ) {
    throw new Error(
      "Strict production OTA release refused mock environment variables (check remote EAS environment variables).",
    );
  }
  const buildProfile = process.env.EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE;
  if (buildProfile !== undefined && buildProfile !== "production") {
    throw new Error(
      `Strict production OTA release refused EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE=${buildProfile}.`,
    );
  }
  for (const overrideKey of [
    "EXPO_UPDATES_FINGERPRINT_OVERRIDE",
    "EXPO_UPDATES_WORKFLOW_OVERRIDE",
    "EX_UPDATES_CUSTOM_INIT",
  ]) {
    if (process.env[overrideKey] !== undefined) {
      throw new Error(`Strict production OTA release refused ${overrideKey}.`);
    }
  }
  const expectedProjectId = process.env.OPENSTEER_MOBILE_EXPECTED_EAS_PROJECT_ID;
  if (expectedProjectId !== undefined && updates.projectId !== expectedProjectId) {
    throw new Error(
      `Strict production OTA release refused overridden EAS project ID (${updates.projectId} !== ${expectedProjectId}).`,
    );
  }
  const expectedChannel = process.env.OPENSTEER_MOBILE_EXPECTED_UPDATES_CHANNEL;
  if (expectedChannel !== undefined && updates.channel !== expectedChannel) {
    throw new Error(
      `Strict production OTA release refused overridden updates channel (${updates.channel} !== ${expectedChannel}).`,
    );
  }
  const expectedCert = process.env.OPENSTEER_MOBILE_EXPECTED_CERTIFICATE_FILE;
  if (expectedCert !== undefined && (updates.certificateFile ?? "") !== expectedCert) {
    throw new Error(
      "Strict production OTA release refused overridden signing certificate configuration.",
    );
  }
}

/**
 * OTA JS updates (EAS Update) are opt-in per build so local/open-source builds stay
 * independent while App Store release builds bind explicitly to an Expo project,
 * channel, fingerprint runtime policy and optional end-to-end signing certificate.
 */
function readMobileUpdatesConfiguration(): MobileUpdatesConfiguration {
  const rawEnabled = process.env.OPENSTEER_MOBILE_UPDATES_ENABLED;
  const enabledFlag = rawEnabled === undefined ? undefined : UpdatesEnabledSchema.parse(rawEnabled);

  const rawProjectId = process.env.OPENSTEER_MOBILE_EAS_PROJECT_ID;
  const rawChannel = process.env.OPENSTEER_MOBILE_UPDATES_CHANNEL;
  const rawCertificate = process.env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE;

  if (enabledFlag === "0") {
    return { enabled: false };
  }

  if (rawProjectId === undefined) {
    if (enabledFlag === "1") {
      throw new Error(
        "OPENSTEER_MOBILE_UPDATES_ENABLED=1 requires OPENSTEER_MOBILE_EAS_PROJECT_ID.",
      );
    }
    if (rawChannel !== undefined || rawCertificate !== undefined) {
      throw new Error(
        "OPENSTEER_MOBILE_UPDATES_CHANNEL and OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE require OPENSTEER_MOBILE_EAS_PROJECT_ID.",
      );
    }
    return { enabled: false };
  }

  const parsedProjectId = EasProjectIdSchema.safeParse(rawProjectId);
  if (!parsedProjectId.success) {
    throw new Error(
      `OPENSTEER_MOBILE_EAS_PROJECT_ID ${parsedProjectId.error.issues[0]?.message ?? "is invalid"}.`,
    );
  }

  const channel =
    rawChannel === undefined
      ? "production"
      : (() => {
          const parsed = UpdatesChannelSchema.safeParse(rawChannel);
          if (!parsed.success) {
            throw new Error(
              `OPENSTEER_MOBILE_UPDATES_CHANNEL ${parsed.error.issues[0]?.message ?? "is invalid"}.`,
            );
          }
          return parsed.data;
        })();

  let certificateFile: string | undefined;
  if (rawCertificate !== undefined) {
    const parsedPath = UpdatesCertificateFileSchema.safeParse(rawCertificate);
    if (!parsedPath.success) {
      throw new Error(
        `OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must name a PEM signing certificate: ${
          parsedPath.error.issues[0]?.message ?? "it is not a usable path"
        }.`,
      );
    }
    const resolved = path.resolve(mobileRoot, parsedPath.data);
    if (!existsSync(resolved)) {
      throw new Error(
        "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must name a PEM signing certificate: no file exists at that path.",
      );
    }
    const pem = readFileSync(resolved, "utf8");
    validateCodeSigningCertificatePem(pem);
    const relative = path.relative(mobileRoot, resolved);
    if (path.isAbsolute(relative)) {
      throw new Error(
        "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must be expressible relative to apps/mobile.",
      );
    }
    const posixRelative = relative.split(path.sep).join("/");
    certificateFile = posixRelative.startsWith(".") ? posixRelative : `./${posixRelative}`;
  }

  return {
    enabled: true,
    projectId: parsedProjectId.data,
    channel,
    ...(certificateFile === undefined ? {} : { certificateFile }),
  };
}

const mobileUpdates = readMobileUpdatesConfiguration();
assertStrictProductionReleaseEnv(mobileUpdates);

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
  // Release builds with OTA configured use Expo fingerprinting so JS updates only reach
  // binaries with matching native modules, plugins, patches and pods; local dev builds
  // use appVersion to keep Metro starts fast.
  runtimeVersion: {
    policy: mobileUpdates.enabled ? "fingerprint" : "appVersion",
  },
  updates: mobileUpdates.enabled
    ? {
        enabled: true,
        url: `https://u.expo.dev/${mobileUpdates.projectId!}`,
        // Local Xcode archives do not receive channel injection from EAS Build profiles.
        requestHeaders: {
          "expo-channel-name": mobileUpdates.channel!,
        },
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
  backgroundColor: "#080808",
  // There is no `newArchEnabled` here because SDK 58 has no other architecture:
  // React Native 0.86 dropped the legacy renderer, so the flag was removed from
  // the config type along with it.
  assetBundlePatterns: ["**/*"],
  ios: {
    bundleIdentifier: iosBundleIdentifier,
    ...(iosBuildNumber === undefined ? {} : { buildNumber: iosBuildNumber }),
    supportsTablet: true,
    // Resizing shares one navigation history and draft owner across device poses.
    infoPlist: {
      // Allow UIKit view controllers to own status-bar visibility and style (needed on iPhone Duo
      // so the status-bar veil and top-band overlays coordinate cleanly with native bars).
      UIViewControllerBasedStatusBarAppearance: true,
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
  extra: {
    androidPushConfigured,
    ...(mobileUpdates.projectId === undefined
      ? {}
      : { eas: { projectId: mobileUpdates.projectId } }),
  },
  android: {
    package: applicationId,
    // WebRTC's plugin requests video/overlay/Bluetooth permissions indiscriminately.
    // Audio uses OS media routing and never discovers or selects Bluetooth devices.
    // Nothing in Opensteer opens the camera, so CAMERA is blocked on Android too.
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
        cameraPermission: false,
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
