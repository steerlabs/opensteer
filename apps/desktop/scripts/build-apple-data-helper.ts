/**
 * Build `Opensteer Apple Data.app`, the only process on a Mac that holds the
 * Contacts, Calendars, Reminders, Automation and Full Disk Access grants.
 *
 *   pnpm --filter @opensteer/desktop build:apple-data-helper
 *
 * The validated external input selects signing. A build without it is ad-hoc
 * signed under its own bundle identifier, with development trust compiled in,
 * and macOS asks for its grants apart from the installed Opensteer's.
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch } from "node:os";
import path from "node:path";
import { appleDataHelperProtocolVersion } from "@opensteer/protocol";
import { plist } from "@opensteer/shared/plist";
import { generateAppleDataContracts } from "../../../scripts/generate-apple-data-contracts.js";
import { signedHelperProtocolVersionKey } from "../src/signed-helpers/metadata.js";
import { buildSwiftProducts } from "./build-swift-products.js";
import { writeHelperAppIcon } from "./helper-app-icon.js";
import {
  nativeBuildProducts,
  nativeReleaseInputs,
  verifyNativeProducts,
} from "./native-build-cache.js";

const usage = `Usage: pnpm --filter @opensteer/desktop build:apple-data-helper [-- --sign "Developer ID Application: …" | --help]

Builds Opensteer Apple Data.app into apps/desktop/native/apple-data-helper/dist/ without launching it.

Related checks:
  swift test --package-path apps/desktop/native/apple-data-helper --filter AppleDataHelperTests
  pnpm exec vitest run apps/desktop/src/apple-data
`;
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

const require = createRequire(import.meta.url);
const { signingMode } = require("./macos-release-identity.cjs") as {
  signingMode: import("./signing-input.cjs").SigningMode;
};
const { signingKeychainArguments } =
  require("./signing-input.cjs") as typeof import("./signing-input.cjs");
const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const directory = path.join(repositoryRoot, "apps/desktop/native/apple-data-helper");
const signed = signingMode.mode === "signed";
const identity = signingMode.mode === "signed" ? signingMode.signing.identity : "-";
const requested = process.argv.indexOf("--sign");
if (requested >= 0 && process.argv[requested + 1] !== identity)
  throw new Error("--sign must match the validated signing input.");
if (process.env.OPENSTEER_DESKTOP_RELEASE === "1" && !signed)
  throw new Error("A Desktop release must sign Opensteer Apple Data.");

const name = "Opensteer Apple Data";
const product = "AppleDataHelper";
const output = path.join(directory, "dist", `${name}.app`);
const staging = `${output}.tmp-${process.pid}`;
const entitlementsPath = path.join(directory, "dist", `entitlements-${process.pid}.plist`);
const architectures = signed ? ["arm64", "x86_64"] : [arch() === "x64" ? "x86_64" : "arm64"];

/**
 * Under the hardened runtime macOS denies Apple events (sending in Messages),
 * Contacts and Calendars (which also covers Reminders) to an app that does not
 * claim them, whatever the person allows. Full Disk Access needs no claim.
 */
const entitlements = {
  "com.apple.security.automation.apple-events": true,
  "com.apple.security.personal-information.addressbook": true,
  "com.apple.security.personal-information.calendars": true,
} as const;

// The contracts and tool lists it serves are compiled in from the catalog.
await generateAppleDataContracts();
const { version } = JSON.parse(
  await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
) as { version: string };

const build = async () => ({
  [product]: path.join(
    buildSwiftProducts(
      directory,
      [product],
      architectures,
      signed ? "release" : "debug",
      signed ? [] : ["-Xswiftc", "-DOPENSTEER_DEV_TRUST"],
    ),
    product,
  ),
});

const packageAndVerify = async (products: Readonly<Record<string, string>>) => {
  try {
    await rm(staging, { force: true, recursive: true });
    const contents = path.join(staging, "Contents");
    await mkdir(path.join(contents, "MacOS"), { recursive: true });
    await mkdir(path.join(contents, "Resources"), { recursive: true });
    await writeFile(path.join(contents, "MacOS", name), await readFile(products[product]!), {
      mode: 0o755,
    });
    await writeHelperAppIcon(
      path.join(repositoryRoot, "apps/web/public/computer-use.png"),
      path.join(contents, "Resources", "AppIcon.icns"),
    );
    await writeFile(
      path.join(contents, "Info.plist"),
      plist({
        CFBundleDevelopmentRegion: "en",
        // The name System Settings shows beside each grant.
        CFBundleDisplayName: name,
        CFBundleExecutable: name,
        CFBundleIconFile: "AppIcon",
        CFBundleIdentifier: signed ? "com.opensteer.data" : "com.opensteer.data.dev",
        CFBundleInfoDictionaryVersion: "6.0",
        CFBundleName: name,
        CFBundlePackageType: "APPL",
        CFBundleShortVersionString: version,
        CFBundleVersion: version,
        LSMinimumSystemVersion: "14.0",
        LSUIElement: true,
        // macOS refuses a request from an app that does not say why it asks.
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
        [signedHelperProtocolVersionKey]: appleDataHelperProtocolVersion,
      }),
    );
    await writeFile(entitlementsPath, plist(entitlements));
    execFileSync(
      "/usr/bin/codesign",
      [
        "--force",
        ...signingKeychainArguments(),
        "--sign",
        identity,
        "--options",
        "runtime",
        ...(signed ? ["--timestamp"] : []),
        "--entitlements",
        entitlementsPath,
        staging,
      ],
      { stdio: "inherit" },
    );
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", staging], {
      stdio: "inherit",
    });
    const xml = execFileSync("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", staging], {
      encoding: "utf8",
    });
    const actual = JSON.parse(
      execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
        encoding: "utf8",
        input: xml,
      }),
    ) as Record<string, unknown>;
    const entries = (value: object) => JSON.stringify(Object.entries(value).sort());
    if (entries(actual) !== entries(entitlements))
      throw new Error("Unexpected Opensteer Apple Data entitlements");
    await rm(output, { force: true, recursive: true });
    await rename(staging, output);
    process.stdout.write(`${output}\n`);
  } finally {
    await rm(staging, { force: true, recursive: true });
    await rm(entitlementsPath, { force: true });
  }
};

if (signed)
  await nativeBuildProducts({
    kind: "apple-data-helper",
    names: [product],
    sourceRevision: process.env.OPENSTEER_SOURCE_REVISION ?? "",
    cacheDirectory: process.env.OPENSTEER_NATIVE_BUILD_CACHE_DIRECTORY,
    inputs: () => nativeReleaseInputs(repositoryRoot, "apple-data-helper", architectures),
    build,
    verify: (files) => verifyNativeProducts(files, architectures),
    packageAndVerify,
  });
else await packageAndVerify(await build());
