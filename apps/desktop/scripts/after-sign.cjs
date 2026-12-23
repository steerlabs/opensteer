const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, lstatSync, readFileSync, readdirSync } = require("node:fs");
const { join, relative, sep } = require("node:path");
const {
  desktopReleaseIdentity,
  validateReleaseEntitlements,
  verifyPackagedMacReleaseIdentity,
} = require("./macos-release-identity.cjs");
const { shippedHarnessArtifactModes } = require("./harness-artifact-modes.cjs");

const { timePhase } = require("../../../scripts/release-phase-timing.cjs");
module.exports = async function verifySignedDesktop(context) {
  globalThis.opensteerSignTiming?.();
  return timePhase("package.after-sign", () => verifySignedDesktopContents(context));
};
async function verifySignedDesktopContents(context) {
  if (context.electronPlatformName === "win32") {
    if (isDesktopRelease()) verifySignedWindowsDesktop(context);
    return;
  }
  if (context.electronPlatformName !== "darwin") return;
  const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const passkeys = require("./passkeys-signing.cjs");
  passkeys.verifyPasskeyAddon(
    appPath,
    true,
    process.env.OPENSTEER_APPLE_TEAM_ID,
    isDesktopRelease() && Boolean(passkeys.releasePasskeyInputs(process.env)),
    isDesktopRelease() && !passkeys.releasePasskeyInputs(process.env),
  );
  passkeys.verifyNoInheritedPasskeyCapability(appPath);
  if (!isDesktopRelease()) {
    const entitlements = signedEntitlements(appPath);
    if (
      entitlements["com.apple.developer.web-browser.public-key-credential"] !== undefined ||
      existsSync(join(appPath, "Contents/embedded.provisionprofile"))
    )
      throw new Error("Development apps must not carry the passkey entitlement or profile");
  }
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  const helperPath = join(appPath, "Contents", "Resources", "runner", "opensteer-native-fs");
  const computerUseAppPath = join(
    appPath,
    "Contents",
    "Resources",
    "computer-use",
    "Opensteer Computer Use.app",
  );
  const computerUseExecutablePath = join(
    computerUseAppPath,
    "Contents",
    "MacOS",
    "Opensteer Computer Use",
  );
  const passwordsAppPath = join(
    appPath,
    "Contents",
    "Resources",
    "passwords",
    "Opensteer Passwords.app",
  );
  const passwordsExecutablePath = join(
    passwordsAppPath,
    "Contents",
    "MacOS",
    "Opensteer Passwords",
  );
  const passwordsWorkerPath = join(
    passwordsAppPath,
    "Contents",
    "Helpers",
    "Opensteer Passwords Import",
  );
  const chromeNativeHostPath = join(
    appPath,
    "Contents",
    "Resources",
    "chrome-native-host",
    "opensteer-chrome-native-host",
  );
  const processSupervisorPath = join(
    appPath,
    "Contents",
    "Resources",
    "process-supervisor",
    "opensteer-process-supervisor",
  );
  const cloudflaredPath = join(appPath, "Contents", "Resources", "cloudflared", "cloudflared");
  const personalRoot = join(appPath, "Contents", "Resources", "personal-runtime");
  const cloudflaredManifestPath = join(
    appPath,
    "Contents",
    "Resources",
    "cloudflared",
    "release.json",
  );
  const cloudflared = exactObject(cloudflaredManifestPath, [
    "architecture",
    "binarySha256",
    "operatingSystem",
    "schemaVersion",
    "version",
  ]);
  const processSupervisor = exactObject(
    join(appPath, "Contents", "Resources", "process-supervisor", "release.json"),
    ["architecture", "binarySha256", "operatingSystem", "schemaVersion"],
  );
  const cloudflaredDigest = createHash("sha256").update(regularFile(cloudflaredPath)).digest("hex");
  if (
    cloudflared.schemaVersion !== 1 ||
    cloudflared.operatingSystem !== "darwin" ||
    cloudflared.binarySha256 !== cloudflaredDigest ||
    !supportsCloudflaredTokenFile(cloudflared.version)
  ) {
    throw new Error("Packaged cloudflared release identity is invalid.");
  }
  const processSupervisorDigest = createHash("sha256")
    .update(regularFile(processSupervisorPath))
    .digest("hex");
  if (
    processSupervisor.schemaVersion !== 1 ||
    processSupervisor.operatingSystem !== "darwin" ||
    processSupervisor.binarySha256 !== processSupervisorDigest
  ) {
    throw new Error("Packaged process-supervisor release identity is invalid.");
  }
  const personalManifest = JSON.parse(
    regularFile(join(personalRoot, "release.json")).toString("utf8"),
  );
  for (const artifact of personalManifest.files) {
    const artifactPath = join(personalRoot, ...artifact.path.split("/"));
    const digest = createHash("sha256").update(regularFile(artifactPath)).digest("hex");
    if (digest !== artifact.sha256) {
      throw new Error(`Signed Personal runtime artifact ${artifact.path} failed verification.`);
    }
  }
  // Every program the bundle declares, including the harness runtimes the
  // Runner spawns, must carry a valid signature and the app's architecture.
  const harnessModes = shippedHarnessArtifactModes();
  const personalExecutables = [
    ...new Set([
      ...Object.values(personalManifest.entrypoints),
      ...(personalManifest.legacyPostgres ? [personalManifest.legacyPostgres.postgres] : []),
      ...personalManifest.files
        .filter(
          ({ path, mode }) =>
            mode === "executable" &&
            /node_modules\/@cloudflare\/workerd-[^/]+\/bin\/workerd$/u.test(path),
        )
        .map(({ path }) => path),
      ...Object.entries(personalManifest.harnesses)
        .filter(([kind]) => harnessModes[kind] === "executable")
        .map(([, program]) => program),
    ]),
  ].map((program) => join(personalRoot, ...program.split("/")));
  for (const executable of personalExecutables)
    if (executable.endsWith("/bin/workerd")) verifyWorkerdEntitlements(executable);
  const sharpNativeLibraries = personalManifest.files
    .filter(
      ({ path }) =>
        path.startsWith("services/node_modules/@img/sharp-") && /\.(?:node|dylib)$/u.test(path),
    )
    .map(({ path }) => join(personalRoot, ...path.split("/")));
  for (const signedPath of [
    computerUseAppPath,
    passwordsAppPath,
    passwordsWorkerPath,
    helperPath,
    chromeNativeHostPath,
    cloudflaredPath,
    processSupervisorPath,
    ...personalExecutables,
    ...sharpNativeLibraries,
  ]) {
    run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", signedPath]);
  }
  verifyGrantHelper(appPath, {
    entitlements: ["com.apple.security.device.audio-input"],
    folder: "dictation",
    identifier: "com.opensteer.dictation",
    name: "Opensteer Dictation",
  });
  verifyGrantHelper(appPath, {
    entitlements: [
      "com.apple.security.automation.apple-events",
      "com.apple.security.personal-information.addressbook",
      "com.apple.security.personal-information.calendars",
    ],
    folder: "apple-data",
    identifier: "com.opensteer.data",
    name: "Opensteer Apple Data",
  });
  // Screen control takes no entitlement: the Mac's app data is another helper's.
  if (Object.keys(signedEntitlements(computerUseAppPath)).length > 0) {
    throw new Error("Opensteer Computer Use must carry no entitlement.");
  }
  // The broker's worker must stay in its sandbox: that entitlement and
  // nothing else, in every build.
  const workerEntitlements = signedEntitlements(passwordsWorkerPath);
  if (
    JSON.stringify(Object.keys(workerEntitlements)) !==
      JSON.stringify(["com.apple.security.app-sandbox"]) ||
    workerEntitlements["com.apple.security.app-sandbox"] !== true
  ) {
    throw new Error(
      "The Opensteer Passwords import worker must carry only the App Sandbox entitlement.",
    );
  }
  const appArchitectures = run(
    "/usr/bin/lipo",
    ["-archs", join(appPath, "Contents", "MacOS", "Opensteer")],
    true,
  ).trim();
  const helperArchitectures = run("/usr/bin/lipo", ["-archs", helperPath], true).trim();
  const computerUseArchitectures = run("/usr/bin/lipo", ["-archs", computerUseExecutablePath], true)
    .trim()
    .split(/\s+/u)
    .sort()
    .join(" ");
  const cloudflaredArchitectures = run("/usr/bin/lipo", ["-archs", cloudflaredPath], true).trim();
  const chromeNativeHostArchitectures = run(
    "/usr/bin/lipo",
    ["-archs", chromeNativeHostPath],
    true,
  ).trim();
  const processSupervisorArchitectures = run(
    "/usr/bin/lipo",
    ["-archs", processSupervisorPath],
    true,
  ).trim();
  if (helperArchitectures !== appArchitectures) {
    throw new Error(
      `Native filesystem helper architecture ${helperArchitectures} does not match app architecture ${appArchitectures}.`,
    );
  }
  if (!helperArchitecturesMatch(computerUseArchitectures, appArchitectures, isDesktopRelease())) {
    throw new Error(
      `Computer use helper must ${isDesktopRelease() ? "be universal" : "match the app architecture"}; found ${computerUseArchitectures || "no architectures"}.`,
    );
  }
  // Desktop releases share one installed broker, like the computer use helper.
  for (const program of [passwordsExecutablePath, passwordsWorkerPath]) {
    const architectures = run("/usr/bin/lipo", ["-archs", program], true).trim();
    if (!helperArchitecturesMatch(architectures, appArchitectures, isDesktopRelease())) {
      throw new Error(
        `${program} must ${isDesktopRelease() ? "be universal" : "match the app architecture"}; found ${architectures || "no architectures"}.`,
      );
    }
  }
  if (cloudflaredArchitectures !== appArchitectures) {
    throw new Error(
      `cloudflared architecture ${cloudflaredArchitectures} does not match app architecture ${appArchitectures}.`,
    );
  }
  if (chromeNativeHostArchitectures !== appArchitectures) {
    throw new Error(
      `Chrome native messaging host architecture ${chromeNativeHostArchitectures} does not match app architecture ${appArchitectures}.`,
    );
  }
  if (processSupervisorArchitectures !== appArchitectures) {
    throw new Error(
      `Process supervisor architecture ${processSupervisorArchitectures} does not match app architecture ${appArchitectures}.`,
    );
  }
  for (const executable of personalExecutables) {
    const executableArchitectures = run("/usr/bin/lipo", ["-archs", executable], true).trim();
    if (executableArchitectures !== appArchitectures) {
      throw new Error(
        `Personal runtime executable ${executable} architecture ${executableArchitectures} does not match app architecture ${appArchitectures}.`,
      );
    }
  }
  for (const library of sharpNativeLibraries) {
    const libraryArchitectures = run("/usr/bin/lipo", ["-archs", library], true).trim();
    if (libraryArchitectures !== appArchitectures) {
      throw new Error(`Personal runtime Sharp library ${library} has the wrong architecture.`);
    }
  }
  require("./home-exit-release.cjs").homeExitRelease(
    join(appPath, "Contents"),
    false,
    isDesktopRelease(),
    { architecture: appArchitectures },
  );
  require("./iphone-bridge-release.cjs").verifyIphoneBridgeRelease(
    join(appPath, "Contents", "Resources", "iphone-bridge"),
    {
      architecture: appArchitectures === "x86_64" ? "amd64" : appArchitectures,
      release: isDesktopRelease(),
      teamId: process.env.OPENSTEER_APPLE_TEAM_ID,
    },
  );
  const manifestArchitecture =
    cloudflaredArchitectures === "x86_64" ? "amd64" : cloudflaredArchitectures;
  if (cloudflared.architecture !== manifestArchitecture) {
    throw new Error("Packaged cloudflared architecture does not match its release manifest.");
  }
  if (processSupervisor.architecture !== manifestArchitecture) {
    throw new Error(
      "Packaged process supervisor architecture does not match its release manifest.",
    );
  }
  if (personalManifest.architecture !== manifestArchitecture) {
    throw new Error("Packaged Personal runtime architecture does not match its release manifest.");
  }
  if (process.env.OPENSTEER_DESKTOP_RELEASE !== "1") return;
  const identity = desktopReleaseIdentity(context.packager.appInfo.version);
  const expectedTeamId = required("OPENSTEER_APPLE_TEAM_ID");
  if (expectedTeamId !== identity.teamId) {
    throw new Error(`The macOS release must use permanent Team ${identity.teamId}.`);
  }
  if (
    context.packager.appInfo.id !== identity.bundleId ||
    context.packager.appInfo.productName !== identity.productName ||
    context.packager.appInfo.productFilename !== "Opensteer"
  ) {
    throw new Error("The packaged macOS application identity does not match its release policy.");
  }
  for (const signedPath of [
    appPath,
    computerUseAppPath,
    passwordsAppPath,
    passwordsWorkerPath,
    helperPath,
    chromeNativeHostPath,
    cloudflaredPath,
    processSupervisorPath,
    ...personalExecutables,
  ]) {
    const detail = run("/usr/bin/codesign", ["-dv", "--verbose=4", signedPath], true);
    if (!detail.split(/\r?\n/u).includes(`TeamIdentifier=${expectedTeamId}`)) {
      throw new Error(`${signedPath} was not signed by expected Team ${expectedTeamId}.`);
    }
  }
  verifyReleasePasswordsBroker(passwordsAppPath, passwordsWorkerPath, expectedTeamId);
  verifyElectronHelperEntitlements(appPath);
  verifyPackagedMacReleaseIdentity(appPath, identity);
}

/**
 * The release broker: its identifiers, Developer ID with the hardened
 * runtime, and the one restricted entitlement its embedded provisioning
 * profile grants, the broker-only keychain group.
 */
function verifyReleasePasswordsBroker(appPath, workerPath, teamId) {
  for (const [signedPath, identifier] of [
    [appPath, "com.opensteer.passwords"],
    [workerPath, "com.opensteer.passwords.import"],
  ]) {
    const detail = run("/usr/bin/codesign", ["-dv", "--verbose=4", signedPath], true);
    const lines = detail.split(/\r?\n/u);
    if (
      !lines.includes(`Identifier=${identifier}`) ||
      !lines.some((line) => line.startsWith("Authority=Developer ID Application:")) ||
      !/^CodeDirectory .* flags=.*\(runtime\)/mu.test(detail) ||
      !/^Timestamp=.+/mu.test(detail)
    ) {
      throw new Error(`${signedPath} does not carry the Opensteer Passwords release signature.`);
    }
  }
  regularFile(join(appPath, "Contents", "embedded.provisionprofile"));
  const group = `${teamId}.com.opensteer.passwords`;
  const entitlements = signedEntitlements(appPath);
  if (
    JSON.stringify(Object.keys(entitlements).sort()) !==
      JSON.stringify([
        "com.apple.application-identifier",
        "com.apple.developer.team-identifier",
        "keychain-access-groups",
      ]) ||
    entitlements["com.apple.application-identifier"] !== group ||
    entitlements["com.apple.developer.team-identifier"] !== teamId ||
    JSON.stringify(entitlements["keychain-access-groups"]) !== JSON.stringify([group])
  ) {
    throw new Error("Opensteer Passwords must claim exactly its own keychain group.");
  }
}

/** A helper app that holds macOS grants: exactly its entitlements, and its release identity. */
function verifyGrantHelper(appPath, helper) {
  const bundle = join(appPath, "Contents", "Resources", helper.folder, `${helper.name}.app`);
  run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", bundle]);
  const actual = signedEntitlements(bundle);
  if (
    JSON.stringify(Object.keys(actual).sort()) !==
      JSON.stringify([...helper.entitlements].sort()) ||
    !Object.values(actual).every((value) => value === true)
  ) {
    throw new Error(`${helper.name} must carry only ${helper.entitlements.join(", ")}.`);
  }
  if (!isDesktopRelease()) return;
  const detail = run("/usr/bin/codesign", ["-dv", "--verbose=4", bundle], true);
  const lines = detail.split(/\r?\n/u);
  if (
    !lines.includes(`Identifier=${helper.identifier}`) ||
    !lines.includes(`TeamIdentifier=${required("OPENSTEER_APPLE_TEAM_ID")}`) ||
    !/^Authority=Developer ID Application:/mu.test(detail) ||
    !detail.includes("runtime")
  ) {
    throw new Error(`${helper.name} has an invalid release identity or runtime.`);
  }
}

/** A signature's entitlements as JSON; an unsigned claim reads as none. */
function signedEntitlements(signedPath) {
  const xml = run("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", signedPath], true)
    .split(/\r?\n/u)
    .filter((line) => !line.startsWith("Executable="))
    .join("\n")
    .trim();
  if (!xml) return {};
  const result = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    encoding: "utf8",
    input: xml,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`The entitlements of ${signedPath} could not be read.`);
  return JSON.parse(result.stdout);
}

function helperArchitecturesMatch(architectures, appArchitectures, release) {
  return (
    computerUseArchitecturesAreUniversal(architectures) ||
    (!release && architectures.trim() === appArchitectures.trim())
  );
}
module.exports.helperArchitecturesMatch = helperArchitecturesMatch;

function computerUseArchitecturesAreUniversal(architectures) {
  return architectures.trim().split(/\s+/u).sort().join(" ") === "arm64 x86_64";
}

module.exports.computerUseArchitecturesAreUniversal = computerUseArchitecturesAreUniversal;
module.exports.signedEntitlements = signedEntitlements;
module.exports.supportsCloudflaredTokenFile = supportsCloudflaredTokenFile;

function isDesktopRelease() {
  return process.env.OPENSTEER_DESKTOP_RELEASE === "1";
}

const windowsSigning = require("./windows-signing.cjs");
const { windowsSignedPrograms } = windowsSigning;
module.exports.windowsSignedPrograms = windowsSignedPrograms;

/**
 * Every Windows program the package ships must carry an embedded, timestamped Authenticode
 * signature: pinned upstream distributions (cloudflared, Node, PostgreSQL, Codex, OpenCode) must
 * match their exact pinned upstream publisher DN, and every other PE must share one Desktop
 * release identity matching `OPENSTEER_WINDOWS_PUBLISHER_NAME`. A release checks them all in one
 * Authenticode run; `identity` replaces that run with a per-file identity for tests.
 */
function verifySignedWindowsDesktop(context, identity) {
  const resources = join(context.appOutDir, "resources");
  const personalManifest = require("./after-pack.cjs").verifyPinnedResources(resources, context);
  const programs = windowsDesktopPrograms(
    context,
    windowsSignedPrograms(personalManifest, shippedHarnessArtifactModes()),
  );
  if (identity) {
    const expectedSigner = identity(programs[0]);
    for (const signedPath of programs.slice(1)) {
      const relativePath = relative(context.appOutDir, signedPath).split(sep).join("/");
      const signer = identity(signedPath);
      if (!windowsSigning.windowsUpstreamPublishers(relativePath) && signer !== expectedSigner)
        throw new Error(`${signedPath} was not signed by the Desktop release identity.`);
    }
    return;
  }
  const publisher = process.env.OPENSTEER_WINDOWS_PUBLISHER_NAME?.trim();
  if (!publisher)
    throw new Error("OPENSTEER_WINDOWS_PUBLISHER_NAME is required to verify a Windows release.");
  // Azure Artifact Signing renews its certificate daily and may rotate intermediate CAs, so
  // the signer identity is its canonical subject DN (with chain trust checked by Status=Valid).
  const summary = windowsSigning.verifyWindowsPackageSignatures(context.appOutDir, programs, {
    expectedPublisher: publisher,
  });
  process.stdout.write(
    `Verified ${summary.releaseCount} release-signed and ${summary.upstreamCount} upstream-signed Windows PE program(s).\n`,
  );
}

/**
 * The packaged app's Windows programs, the app first: what the release must ship (its pinned
 * helpers, cloudflared, the passkey helper and every Personal runtime program) and every other
 * PE file anywhere in the package, so nothing ships without a check.
 */
function windowsDesktopPrograms(context, personalPrograms) {
  const resources = join(context.appOutDir, "resources");
  const computerUseDriver = join(resources, "computer-use", "opensteer-computer-use.exe");
  const required = [
    join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`),
    join(resources, "app.asar.unpacked", "dist", "passkeys", "opensteer-passkeys.exe"),
    join(resources, "cloudflared", "cloudflared.exe"),
    join(resources, "process-supervisor", "opensteer-process-supervisor.exe"),
    join(resources, "runner", "opensteer-native-fs.exe"),
    join(resources, "chrome-native-host", "opensteer-chrome-native-host.exe"),
    // The computer use driver ships in every release (`verifyPinnedResources` required it) and
    // may be absent only from a contributor build; it is signed when staged, never re-signed.
    ...(existsSync(computerUseDriver) ? [computerUseDriver] : []),
    ...personalPrograms.map((program) =>
      join(resources, "personal-runtime", ...program.split("/")),
    ),
  ];
  for (const program of required) regularFile(program);
  return [...new Set([...required, ...windowsPortableExecutables(context.appOutDir)])];
}

/** Electron's executable, its DLLs and unpacked native code (NSIS adds `elevate.exe` later, checked by `prepareWindows`). */
function windowsPortableExecutables(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .flatMap((entry) => {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) return windowsPortableExecutables(entryPath);
      if (!/\.(?:exe|dll|node)$/iu.test(entry.name)) return [];
      if (!entry.isFile()) throw new Error(`${entryPath} must be a real regular file.`);
      return [entryPath];
    });
}
module.exports.verifySignedWindowsDesktop = verifySignedWindowsDesktop;

function regularFile(filePath) {
  const metadata = lstatSync(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${filePath} must be a real regular file.`);
  }
  return readFileSync(filePath);
}

function exactObject(filePath, keys) {
  const value = JSON.parse(regularFile(filePath).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${filePath} must contain one JSON object.`);
  }
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())) {
    throw new Error(`${filePath} contains an unexpected manifest shape.`);
  }
  return value;
}

function supportsCloudflaredTokenFile(version) {
  if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(version)) return false;
  const [year, month] = version.split(".").map(Number);
  return year > 2025 || (year === 2025 && month >= 4);
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for a macOS release.`);
  return value;
}

function run(executable, arguments_, capture = false) {
  const result = spawnSync(executable, arguments_, {
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${executable} ${arguments_.join(" ")} failed with exit ${result.status}.`);
  }
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function verifyElectronHelperEntitlements(appPath, readEntitlements = signedEntitlements) {
  const frameworks = join(appPath, "Contents", "Frameworks");
  for (const entry of readdirSync(frameworks)) {
    if (/ Helper(?: \(.*\))?\.app$/u.test(entry)) {
      validateReleaseEntitlements(readEntitlements(join(frameworks, entry)));
    }
  }
}
module.exports.verifyElectronHelperEntitlements = verifyElectronHelperEntitlements;

function verifyWorkerdEntitlements(executable, read = signedEntitlements) {
  const entitlements = read(executable);
  if (
    JSON.stringify(Object.keys(entitlements)) !==
      JSON.stringify(["com.apple.security.cs.allow-jit"]) ||
    entitlements["com.apple.security.cs.allow-jit"] !== true
  )
    throw new Error("workerd must carry only the JIT entitlement.");
}
module.exports.verifyWorkerdEntitlements = verifyWorkerdEntitlements;
