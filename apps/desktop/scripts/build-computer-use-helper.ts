import { buildSwiftProducts } from "./build-swift-products.js";
/**
 * Build `Opensteer Computer Use.app` — the only process on a Mac that holds the
 * Accessibility and Screen Recording grants.
 *
 *   pnpm --filter @opensteer/desktop build:computer-use-helper
 *
 * The validated external input selects signing; Swift derives peer authority
 * from the running helper's own signature. Non-release builds without signing input pass
 * OPENSTEER_DEV_TRUST to Swift. Distributable release builds require valid signing
 * input and never pass that condition. See docs/releases.md#signing. --sign, if supplied, must match the input identity.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { arch } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computerUseHelperProtocolVersion } from "@opensteer/protocol";
import { signedHelperProtocolVersionKey } from "../src/signed-helpers/metadata.js";
import { generateAppleDataContracts } from "../../../scripts/generate-apple-data-contracts.js";
import {
  nativeBuildProducts,
  nativeReleaseInputs,
  verifyNativeProducts,
} from "./native-build-cache.js";
import {
  buildPortableComputerUse,
  portableArchitecture,
  portableComputerUseTarget,
} from "./portable-computer-use.js";

const { signingKeychainArguments } = createRequire(import.meta.url)(
  "./signing-input.cjs",
) as typeof import("./signing-input.cjs");

const desktopDirectory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const repositoryRoot = path.resolve(desktopDirectory, "../..");
const packageDirectory = path.join(desktopDirectory, "native/computer-use");
const entitlementsPath = path.join(packageDirectory, "dist", "entitlements.plist");

const bundleIdentifier = "com.opensteer.computer-use";
const productName = "Opensteer Computer Use";
const minimumSystemVersion = "14.0";
const lockedUseMinimumSystemVersion = "14.4";
const guardianProduct = "LockedUseGuardian";
const guardianName = "Opensteer Locked Use Guardian";
const guardianIdentifier = "com.opensteer.computer-use.guardian";
const installerProduct = "LockedUseInstaller";
const installerName = "Opensteer Locked Use Installer";
const installerIdentifier = "com.opensteer.computer-use.locked-use-installer";
const installerToolProduct = "LockedUseInstallerTool";
const installerToolName = "OpensteerLockedUseInstallerTool";
const installerToolIdentifier = "com.opensteer.computer-use.locked-use-installer-tool";
const authorizationPluginProduct = "LockedUseAuthorizationPlugin";
const authorizationPluginName = "OpensteerLockedUseAuthorizationPlugin";
const authorizationPluginIdentifier = "com.opensteer.computer-use.authorization-plugin";
const authorizationPluginBundleName = `${authorizationPluginName}.bundle`;
const authorizationPluginSource = path.join(
  packageDirectory,
  "LockedUseAuthorizationPlugin",
  "AuthorizationPlugin.c",
);
/** `LockedUsePluginRevision.infoKey` in Swift. */
const lockedUsePluginRevisionKey = "OpensteerLockedUsePluginRevision";
const compilerProducts = [
  "ComputerUseHelper",
  guardianProduct,
  installerProduct,
  installerToolProduct,
  authorizationPluginProduct,
] as const;
const releaseArchitectures = ["arm64", "x86_64"] as const;

const require = createRequire(import.meta.url);
// Read when the Mac build starts: a Windows or Linux build never needs Apple signing input.
const macosReleaseIdentity = require("./macos-release-identity.cjs") as {
  signingMode: import("./signing-input.cjs").SigningMode;
};

async function main(): Promise<void> {
  const mode = macosReleaseIdentity.signingMode;
  const requested = signingIdentity(process.argv.slice(2));
  const identity = mode.mode === "signed" ? mode.signing.identity : undefined;
  if (requested !== undefined && requested !== identity)
    throw Error("--sign must match the validated signing input.");
  const release = Boolean(identity);
  if (process.env.OPENSTEER_DESKTOP_RELEASE === "1" && !release) {
    throw new Error("A Desktop release must pass --sign <identity> for the Computer use helper.");
  }
  const version = await helperVersion();
  const pluginTeamId = mode.mode === "signed" ? mode.signing.teamId : "AAAAAAAAAA";
  const pluginRevision = await authorizationPluginRevision(pluginTeamId);
  const output = path.join(packageDirectory, "dist", `${productName}.app`);
  const staging = `${output}.tmp-${process.pid}`;

  await rm(path.join(packageDirectory, "build/generated"), { recursive: true, force: true });
  await rm(
    path.join(packageDirectory, "Sources/ComputerUseCore/Support/PeerRequirement.generated.swift"),
    { force: true },
  );
  await generateAppleDataContracts();
  process.stdout.write(
    release
      ? "Peer requirement: own signature team, Developer ID and exact desktop identifiers.\n"
      : "Peer requirement: development trust, same user.\n",
  );
  if (process.argv.includes("--requirement-only")) return;

  const architectures: readonly (typeof releaseArchitectures)[number][] = release
    ? releaseArchitectures
    : [arch() === "x64" ? "x86_64" : "arm64"];
  const build = async () => {
    const swiftDirectory = await buildSwift(release);
    return {
      ComputerUseHelper: path.join(swiftDirectory, "ComputerUseHelper"),
      [guardianProduct]: path.join(swiftDirectory, guardianProduct),
      [installerProduct]: path.join(swiftDirectory, installerProduct),
      [installerToolProduct]: path.join(swiftDirectory, installerToolProduct),
      [authorizationPluginProduct]: await buildAuthorizationPlugin(architectures, pluginTeamId),
    };
  };
  const packageAndVerify = async (products: Readonly<Record<string, string>>) => {
    const executable = products.ComputerUseHelper;
    const guardian = products[guardianProduct];
    const installer = products[installerProduct];
    const installerTool = products[installerToolProduct];
    const authorizationPlugin = products[authorizationPluginProduct];
    if (!executable || !guardian || !installer || !installerTool || !authorizationPlugin)
      throw Error("Computer use compiler product missing");

    try {
      await rm(staging, { force: true, recursive: true });
      const contents = path.join(staging, "Contents");
      await mkdir(path.join(contents, "MacOS"), { mode: 0o755, recursive: true });
      await mkdir(path.join(contents, "Resources"), { mode: 0o755, recursive: true });
      const helpers = path.join(contents, "Helpers");
      await mkdir(helpers, { mode: 0o755, recursive: true });

      await writeFile(path.join(contents, "PkgInfo"), "APPL????", { mode: 0o644 });
      await writeFile(path.join(contents, "Info.plist"), infoPlist(version, pluginRevision), {
        mode: 0o644,
      });
      await copyExecutable(executable, path.join(contents, "MacOS", productName));
      await writeAppIcon(path.join(contents, "Resources", "AppIcon.icns"));

      const guardianApp = path.join(helpers, `${guardianName}.app`);
      await packageNestedApp({
        app: guardianApp,
        executable: guardian,
        executableName: guardianName,
        identifier: guardianIdentifier,
        version,
      });

      const installerApp = path.join(helpers, `${installerName}.app`);
      await packageNestedApp({
        app: installerApp,
        executable: installer,
        executableName: installerName,
        identifier: installerIdentifier,
        version,
      });
      const installerResources = path.join(installerApp, "Contents", "Resources");
      const toolDestination = path.join(installerResources, installerToolName);
      await copyExecutable(installerTool, toolDestination);
      const pluginBundle = path.join(installerResources, authorizationPluginBundleName);
      await packageAuthorizationPlugin(pluginBundle, authorizationPlugin, version, pluginRevision);

      // Every nested identity is sealed before its parent. The installer app
      // signature therefore protects the exact privileged tool and plug-in it
      // presents, and the outer helper signature protects both nested apps.
      await signCode(toolDestination, installerToolIdentifier, identity);
      await signCode(pluginBundle, authorizationPluginIdentifier, identity);
      await signCode(installerApp, installerIdentifier, identity);
      await signCode(guardianApp, guardianIdentifier, identity);
      await signCode(staging, bundleIdentifier, identity, true);
      for (const signed of [toolDestination, pluginBundle, installerApp, guardianApp]) {
        await run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", signed]);
      }
      await run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", staging]);
      await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", staging]);

      await rm(output, { force: true, recursive: true });
      await mkdir(path.dirname(output), { mode: 0o755, recursive: true });
      await rename(staging, output);
    } catch (error) {
      await rm(staging, { force: true, recursive: true }).catch(() => undefined);
      throw error;
    }
  };
  if (identity)
    await nativeBuildProducts({
      kind: "computer-use",
      names: compilerProducts,
      sourceRevision: process.env.OPENSTEER_SOURCE_REVISION ?? "",
      cacheDirectory: process.env.OPENSTEER_NATIVE_BUILD_CACHE_DIRECTORY,
      inputs: () =>
        nativeReleaseInputs(repositoryRoot, "computer-use", architectures, {
          authorizationPluginTeamId: pluginTeamId,
        }),
      build,
      verify: (files) => verifyNativeProducts(files, architectures),
      packageAndVerify,
    });
  else await packageAndVerify(await build());

  process.stdout.write(
    `Architectures: ${architectures.join(", ")}\n` +
      (release
        ? `Signed with the release identity and the hardened runtime.\n`
        : "Ad-hoc signed: this is a development build and macOS will treat it as a new app " +
          "the first time it asks for a grant.\n"),
  );
  process.stdout.write(`${output}\n`);
}

/** Release output is universal; development explicitly targets this host. */
async function buildSwift(release: boolean): Promise<string> {
  return buildSwiftProducts(
    packageDirectory,
    ["ComputerUseHelper", guardianProduct, installerProduct, installerToolProduct],
    release ? releaseArchitectures : [arch() === "x64" ? "x86_64" : "arm64"],
    "release",
    !release ? ["-Xswiftc", "-DOPENSTEER_DEV_TRUST"] : [],
  );
}

/** Everything that shapes the plug-in except its architecture slices. */
function authorizationPluginCompilerArguments(teamId: string): string[] {
  if (!/^[A-Z0-9]{10}$/u.test(teamId)) throw Error("Invalid Locked Use plug-in team id.");
  return [
    `-mmacosx-version-min=${lockedUseMinimumSystemVersion}`,
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-bundle",
    "-framework",
    "CoreFoundation",
    "-framework",
    "Security",
    `-DOPENSTEER_TEAM_ID=${JSON.stringify(teamId)}`,
  ];
}

/**
 * Installing the plug-in changes the Mac's unlock policy and needs the person's
 * administrator approval, so a Mac keeps it until the plug-in itself changes.
 * Its revision covers exactly what builds it: the release version would ask
 * again after every update.
 */
async function authorizationPluginRevision(teamId: string): Promise<string> {
  return createHash("sha256")
    .update(JSON.stringify(authorizationPluginCompilerArguments(teamId)))
    .update("\0")
    .update(await readFile(authorizationPluginSource))
    .digest("hex");
}

async function buildAuthorizationPlugin(
  architectures: readonly (typeof releaseArchitectures)[number][],
  teamId: string,
): Promise<string> {
  const compilerArguments = authorizationPluginCompilerArguments(teamId);
  const directory = path.join(packageDirectory, ".build", "locked-use-authorization-plugin");
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const slices: string[] = [];
  for (const architecture of architectures) {
    const output = path.join(directory, architecture);
    await run("/usr/bin/xcrun", [
      "clang",
      "-arch",
      architecture,
      ...compilerArguments,
      authorizationPluginSource,
      "-o",
      output,
    ]);
    slices.push(output);
  }
  const universal = path.join(directory, authorizationPluginProduct);
  if (slices.length === 1) await copyExecutable(slices[0]!, universal);
  else await run("/usr/bin/lipo", ["-create", ...slices, "-output", universal]);
  return universal;
}

function signingIdentity(arguments_: readonly string[]): string | undefined {
  const index = arguments_.indexOf("--sign");
  if (index === -1) return undefined;
  const identity = arguments_[index + 1]?.trim();
  if (!identity) throw new Error("--sign requires a signing identity.");
  if (arguments_.indexOf("--sign", index + 1) !== -1) {
    throw new Error("--sign may be provided only once.");
  }
  return identity;
}

async function copyExecutable(source: string, destination: string): Promise<void> {
  const bytes = await readFile(source);
  await writeFile(destination, bytes, { mode: 0o755 });
}

async function packageNestedApp(options: {
  readonly app: string;
  readonly executable: string;
  readonly executableName: string;
  readonly identifier: string;
  readonly version: string;
}): Promise<void> {
  const contents = path.join(options.app, "Contents");
  await mkdir(path.join(contents, "MacOS"), { mode: 0o755, recursive: true });
  await mkdir(path.join(contents, "Resources"), { mode: 0o755, recursive: true });
  await writeFile(path.join(contents, "PkgInfo"), "APPL????", { mode: 0o644 });
  await writeFile(
    path.join(contents, "Info.plist"),
    nestedAppInfoPlist(options.executableName, options.identifier, options.version),
    { mode: 0o644 },
  );
  await copyExecutable(options.executable, path.join(contents, "MacOS", options.executableName));
}

async function packageAuthorizationPlugin(
  bundle: string,
  executable: string,
  version: string,
  revision: string,
): Promise<void> {
  const contents = path.join(bundle, "Contents");
  await mkdir(path.join(contents, "MacOS"), { mode: 0o755, recursive: true });
  await writeFile(path.join(contents, "Info.plist"), pluginInfoPlist(version, revision), {
    mode: 0o644,
  });
  await copyExecutable(executable, path.join(contents, "MacOS", authorizationPluginName));
}

function infoPlist(version: string, pluginRevision: string): string {
  // Neither Accessibility nor Screen Recording takes a usage-description
  // string: macOS composes those two prompts itself from the app's name, and
  // there is no `NSAccessibilityUsageDescription` or
  // `NSScreenCaptureUsageDescription` key in any macOS SDK. Contacts,
  // Calendars and Reminders do: macOS refuses a request from an app that does
  // not say why it asks. What the person reads in System Settings is
  // `CFBundleDisplayName`, which is why that is the name the panels use.
  const entries: Record<string, string | boolean | number> = {
    CFBundleDevelopmentRegion: "en",
    CFBundleDisplayName: productName,
    CFBundleExecutable: productName,
    CFBundleIconFile: "AppIcon",
    CFBundleIdentifier: bundleIdentifier,
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleName: productName,
    CFBundlePackageType: "APPL",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: minimumSystemVersion,
    LSUIElement: true,
    NSAppleEventsUsageDescription:
      "Opensteer sends messages in Messages when you let agents use it.",
    NSCalendarsFullAccessUsageDescription:
      "Opensteer uses your calendars when you let agents read or change them.",
    NSContactsUsageDescription: "Opensteer reads your contacts when you let agents use them.",
    NSHighResolutionCapable: true,
    NSRemindersFullAccessUsageDescription:
      "Opensteer uses your reminders when you let agents read or change them.",
    NSSupportsAutomaticTermination: false,
    NSSupportsSuddenTermination: false,
    // What the installer compares before the version: a build between
    // releases shares the last release's version.
    [signedHelperProtocolVersionKey]: computerUseHelperProtocolVersion,
    // The installed Locked Use plug-in this helper accepts.
    [lockedUsePluginRevisionKey]: pluginRevision,
  };
  const body = Object.entries(entries)
    .map(([key, value]) =>
      typeof value === "boolean"
        ? `\t<key>${key}</key>\n\t<${value}/>`
        : typeof value === "number"
          ? `\t<key>${key}</key>\n\t<integer>${value}</integer>`
          : `\t<key>${key}</key>\n\t<string>${value}</string>`,
    )
    .join("\n");
  return plist(body);
}

function nestedAppInfoPlist(name: string, identifier: string, version: string): string {
  return plist(
    [
      ["CFBundleDevelopmentRegion", "en"],
      ["CFBundleDisplayName", name],
      ["CFBundleExecutable", name],
      ["CFBundleIdentifier", identifier],
      ["CFBundleInfoDictionaryVersion", "6.0"],
      ["CFBundleName", name],
      ["CFBundlePackageType", "APPL"],
      ["CFBundleShortVersionString", version],
      ["CFBundleVersion", version],
      ["LSMinimumSystemVersion", lockedUseMinimumSystemVersion],
    ]
      .map(([key, value]) => `\t<key>${key}</key>\n\t<string>${value}</string>`)
      .concat(["\t<key>LSUIElement</key>\n\t<true/>"])
      .join("\n"),
  );
}

function pluginInfoPlist(version: string, revision: string): string {
  return plist(
    [
      ["CFBundleDevelopmentRegion", "en"],
      ["CFBundleExecutable", authorizationPluginName],
      ["CFBundleIdentifier", authorizationPluginIdentifier],
      ["CFBundleInfoDictionaryVersion", "6.0"],
      ["CFBundleName", authorizationPluginName],
      ["CFBundlePackageType", "BNDL"],
      ["CFBundleShortVersionString", version],
      ["CFBundleVersion", version],
      ["LSMinimumSystemVersion", lockedUseMinimumSystemVersion],
      [lockedUsePluginRevisionKey, revision],
    ]
      .map(([key, value]) => `\t<key>${key}</key>\n\t<string>${value}</string>`)
      .join("\n"),
  );
}

/** A property list document around one dictionary's entries. */
function plist(body: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ` +
    `"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`
  );
}

/**
 * Under the hardened runtime macOS denies Apple events (sending in Messages),
 * Contacts and Calendars (which also covers Reminders) to an app that does not
 * claim them, whatever the person allows. Full Disk Access needs no claim. A
 * development build is not hardened and needs none.
 */
const hardenedRuntimeEntitlements = [
  "com.apple.security.automation.apple-events",
  "com.apple.security.personal-information.addressbook",
  "com.apple.security.personal-information.calendars",
] as const;

async function signCode(
  target: string,
  identifier: string,
  identity: string | undefined,
  useHelperEntitlements = false,
): Promise<void> {
  const entitlements = identity && useHelperEntitlements ? entitlementsPath : null;
  if (entitlements) {
    await mkdir(path.dirname(entitlements), { mode: 0o755, recursive: true });
    await writeFile(
      entitlements,
      plist(hardenedRuntimeEntitlements.map((key) => `\t<key>${key}</key>\n\t<true/>`).join("\n")),
      { encoding: "utf8", mode: 0o644 },
    );
  }
  await run("/usr/bin/codesign", [
    "--force",
    ...signingKeychainArguments(),
    "--sign",
    identity ?? "-",
    ...(identity ? ["--timestamp", "--options", "runtime"] : []),
    ...(entitlements ? ["--entitlements", entitlements] : []),
    "--identifier",
    identifier,
    target,
  ]);
}

/**
 * The release version is the one the root manifest declares; the Desktop
 * manifest carries `0.0.0` until packaging rewrites it, and a helper whose
 * `CFBundleVersion` is `0.0.0` would never be replaced by the installer, which
 * only ever upgrades.
 */
async function helperVersion(): Promise<string> {
  const pattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
  const desktop = await manifestVersion(path.join(desktopDirectory, "package.json"));
  if (pattern.test(desktop) && desktop !== "0.0.0") return desktop;
  const root = await manifestVersion(path.join(repositoryRoot, "package.json"));
  if (!pattern.test(root)) {
    throw new Error("Opensteer does not declare a stable release version to build the helper at.");
  }
  return root;
}

async function manifestVersion(manifestPath: string): Promise<string> {
  const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  return typeof manifest === "object" && manifest !== null && "version" in manifest
    ? String((manifest as { version: unknown }).version)
    : "";
}

/**
 * Build the helper icon from its own mark, the Opensteer circle with a pointer
 * badge: System Settings lists the helper beside Opensteer itself, and two
 * identical icons there are how a person switches on the wrong one.
 */
async function writeAppIcon(destination: string): Promise<void> {
  const iconset = `${destination}.iconset`;
  await rm(iconset, { force: true, recursive: true });
  await mkdir(iconset, { mode: 0o755, recursive: true });
  const master = path.join(iconset, "icon_512x512@2x.png");
  await run(
    "/usr/bin/sips",
    [
      "-z",
      "1024",
      "1024",
      path.join(repositoryRoot, "apps/web/public/computer-use.png"),
      "--out",
      master,
    ],
    repositoryRoot,
    "ignore",
  );
  for (const [name, size] of [
    ["icon_16x16", 16],
    ["icon_16x16@2x", 32],
    ["icon_32x32", 32],
    ["icon_32x32@2x", 64],
    ["icon_128x128", 128],
    ["icon_128x128@2x", 256],
    ["icon_256x256", 256],
    ["icon_256x256@2x", 512],
    ["icon_512x512", 512],
  ] as const) {
    await run(
      "/usr/bin/sips",
      ["-z", String(size), String(size), master, "--out", path.join(iconset, `${name}.png`)],
      repositoryRoot,
      "ignore",
    );
  }
  await run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", destination]);
  await rm(iconset, { force: true, recursive: true });
}

async function run(
  executable: string,
  arguments_: readonly string[],
  cwd: string = repositoryRoot,
  stdio: "ignore" | "inherit" = "inherit",
): Promise<void> {
  if (arguments_.includes("--keychain"))
    process.stdout.write(
      `${executable} ${arguments_.map((value) => JSON.stringify(value)).join(" ")}\n`,
    );
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(executable, [...arguments_], {
      cwd,
      env: process.env,
      shell: false,
      stdio,
    });
    child.once("error", rejectPromise);
    child.once("exit", (code, signal) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${executable} failed (${signal ?? `exit ${code}`}).`));
    });
  });
}

/** Windows and Linux build the Rust driver instead (`native/computer-use-rs`); a Mac never does. */
async function buildPortable(): Promise<void> {
  const target = portableComputerUseTarget(process.env, process.platform, arch());
  if (target === null) throw new Error("The computer use driver is built on Windows or Linux.");
  await buildPortableComputerUse({
    desktopDirectory,
    target,
    hostArchitecture: portableArchitecture(arch()),
    release: process.env.OPENSTEER_DESKTOP_RELEASE === "1",
  });
}

(process.platform === "win32" || process.platform === "linux" ? buildPortable() : main()).catch(
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
