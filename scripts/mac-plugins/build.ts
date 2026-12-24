/**
 * Build the plugins that are Mac apps, each as its catalog entry needs it:
 *
 *   <out>/<id>/app.zip    the app, which the catalog serves under its own SHA-256
 *   <out>/<id>/app.json   its bundle identifier, its build number and its tools, exactly as the
 *                         app's `tools/list` returns them
 *
 *   pnpm build:mac-plugins [<id>…] [--out <dir>] [--skip-notarization]
 *
 * A plugin is `plugins/<id>`: `catalog.json` is what the catalog says of it, `app.json` its build
 * number and what macOS shows when it asks for a permission, and the rest a Swift package. With a
 * signing input the app is the released one: universal, Developer ID and notarized. Without, it is
 * a development build: ad-hoc signed under an identifier of its own (`…-dev`), so that macOS asks
 * for its permissions apart from the released one's, and only a development Opensteer runs it.
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const usage = `Usage: pnpm build:mac-plugins [<id>…] [options]

Options:
  --out <dir>           Where to write them (default: dist/mac-plugins)
  --skip-notarization   Leave a signed app out of Apple's hands. A released Opensteer refuses it.
  -h, --help            Show this help`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h", default: false },
    out: { type: "string", default: "dist/mac-plugins" },
    "skip-notarization": { type: "boolean", default: false },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}

const [
  { z },
  { macPluginPermissionKeys },
  local,
  { sha256File },
  { plist },
  icon,
  swift,
  { requireSafeCaller },
] = await Promise.all([
  import("zod"),
  import("../../packages/core/src/device-facts.js"),
  import("../../packages/integration-core/src/local-mcp.js"),
  import("../../packages/shared/src/fileDigest.js"),
  import("../../packages/shared/src/plist.js"),
  import("../../apps/desktop/scripts/helper-app-icon.js"),
  import("../../apps/desktop/scripts/build-swift-products.js"),
  import("./safe-caller.js"),
]);
const require = createRequire(import.meta.url);
const { readSigningMode, signingKeychainArguments } =
  require("../../apps/desktop/scripts/signing-input.cjs") as typeof import("../../apps/desktop/scripts/signing-input.cjs");

/**
 * What each permission takes of an app under the hardened runtime: the claim without which macOS
 * refuses whatever the person allows, and the key of the sentence it shows them. Full Disk Access
 * has neither, as macOS never asks for it.
 */
const macos: Readonly<
  Record<(typeof macPluginPermissionKeys)[number], { claim: string; reason: string } | null>
> = {
  automation: {
    claim: "com.apple.security.automation.apple-events",
    reason: "NSAppleEventsUsageDescription",
  },
  calendars: {
    claim: "com.apple.security.personal-information.calendars",
    reason: "NSCalendarsFullAccessUsageDescription",
  },
  contacts: {
    claim: "com.apple.security.personal-information.addressbook",
    reason: "NSContactsUsageDescription",
  },
  "full-disk-access": null,
  reminders: {
    claim: "com.apple.security.personal-information.calendars",
    reason: "NSRemindersFullAccessUsageDescription",
  },
};
const permission = z.enum(macPluginPermissionKeys);
const CatalogSchema = z.object({
  /** What macOS calls the app. */
  app: local.MacAppLaunchSchema.shape.name,
  minimumOS: z.string(),
  permissions: z.array(permission),
});
const AppSchema = z.strictObject({
  build: local.MacAppLaunchSchema.shape.build,
  /** What macOS shows the person as it asks. */
  asks: z.partialRecord(permission, z.string().min(1)),
});

const repository = path.resolve(import.meta.dirname, "../..");
const json = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));
const signing = readSigningMode();
const signed = signing.mode === "signed";
const run = (file: string, arguments_: readonly string[]) =>
  execFileSync(file, [...arguments_], { stdio: "inherit" });
const zip = (app: string, archive: string) =>
  run("/usr/bin/ditto", [
    "-c",
    "-k",
    "--norsrc",
    "--noextattr",
    "--noacl",
    "--keepParent",
    app,
    archive,
  ]);

/** The oldest Opensteer the apps answer, from the one place that says it. */
async function minimumDesktopVersion(): Promise<string> {
  const kit = path.join(repository, "packages/mac-plugin-kit/Sources/MacPluginKit");
  const identity = await readFile(path.join(kit, "PluginAppIdentity.swift"), "utf8");
  return /minimumDesktopVersion = "([^"]*)"/u.exec(identity)?.[1] ?? "missing";
}

/** Apple's ticket is stapled to the app, so a Mac that is offline can check it too. */
function notarize(app: string, archive: string): void {
  const { APPLE_API_ISSUER, APPLE_API_KEY, APPLE_API_KEY_ID } = process.env;
  const profile = signing.mode === "signed" ? signing.signing.notarizationProfile : undefined;
  const credentials =
    APPLE_API_KEY && APPLE_API_KEY_ID && APPLE_API_ISSUER
      ? ["--key", APPLE_API_KEY, "--key-id", APPLE_API_KEY_ID, "--issuer", APPLE_API_ISSUER]
      : profile
        ? ["--keychain-profile", profile, ...signingKeychainArguments()]
        : null;
  if (!credentials)
    throw new Error("Notarization has no credentials. --skip-notarization builds without it.");
  zip(app, archive);
  run("/usr/bin/xcrun", ["notarytool", "submit", archive, ...credentials, "--wait"]);
  run("/usr/bin/xcrun", ["stapler", "staple", app]);
}

async function build(id: string): Promise<void> {
  const source = path.join(repository, "plugins", id);
  const {
    app: name,
    minimumOS,
    permissions,
  } = CatalogSchema.parse(await json(path.join(source, "catalog.json")));
  const { asks, build } = AppSchema.parse(await json(path.join(source, "app.json")));
  const needs = permissions.flatMap((key) => {
    const known = macos[key];
    if (!known) return [];
    const reason = asks[key];
    if (!reason) throw new Error(`${id} asks for ${key} without saying why.`);
    return [{ ...known, sentence: reason }];
  });
  const product = id.replace(/(?:^|-)([a-z])/gu, (_, letter: string) => letter.toUpperCase());
  const bundleId = local.MacAppBundleIdSchema.parse(
    `${local.macAppBundlePrefix}${id}${signed ? "" : "-dev"}`,
  );
  const products = swift.buildSwiftProducts(
    source,
    [product],
    signed ? ["arm64", "x86_64"] : [arch() === "x64" ? "x86_64" : "arm64"],
    signed ? "release" : "debug",
    [
      // Only the frameworks this plugin uses are loaded as it starts.
      "-Xlinker",
      "-dead_strip_dylibs",
      ...(signed ? [] : ["-Xswiftc", "-DOPENSTEER_DEV_TRUST"]),
    ],
  );

  const output = path.resolve(repository, values.out, id);
  await rm(output, { force: true, recursive: true });
  const app = path.join(output, `${name}.app`);
  const contents = path.join(app, "Contents");
  await mkdir(path.join(contents, "MacOS"), { recursive: true });
  await mkdir(path.join(contents, "Resources"));
  await writeFile(
    path.join(contents, "MacOS", name),
    await readFile(path.join(products, product)),
    {
      mode: 0o755,
    },
  );
  await icon.writeHelperAppIcon(
    path.join(source, "icon.png"),
    path.join(contents, "Resources", "AppIcon.icns"),
  );
  await writeFile(
    path.join(contents, "Info.plist"),
    plist({
      CFBundleDevelopmentRegion: "en",
      CFBundleDisplayName: name,
      CFBundleExecutable: name,
      CFBundleIconFile: "AppIcon",
      CFBundleIdentifier: bundleId,
      CFBundleInfoDictionaryVersion: "6.0",
      CFBundleName: name,
      CFBundlePackageType: "APPL",
      CFBundleShortVersionString: String(build),
      CFBundleVersion: String(build),
      LSMinimumSystemVersion: minimumOS,
      LSUIElement: true,
      NSHighResolutionCapable: true,
      NSSupportsAutomaticTermination: false,
      NSSupportsSuddenTermination: false,
      ...Object.fromEntries(needs.map(({ reason, sentence }) => [reason, sentence])),
    }),
  );
  const claims = path.join(output, "entitlements.plist");
  await writeFile(claims, plist(Object.fromEntries(needs.map(({ claim }) => [claim, true]))));
  run("/usr/bin/codesign", [
    "--force",
    ...signingKeychainArguments(),
    "--sign",
    signing.mode === "signed" ? signing.signing.identity : "-",
    "--options",
    "runtime",
    ...(signed ? ["--timestamp"] : []),
    "--entitlements",
    claims,
    app,
  ]);
  await rm(claims);
  const archive = path.join(output, "app.zip");
  if (signed && !values["skip-notarization"]) {
    notarize(app, archive);
    await rm(archive);
  }
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  zip(app, archive);
  const { size } = await stat(archive);
  if (size > local.macAppMaxArchiveBytes) throw new Error(`${id} is too large to install.`);
  await rm(app, { recursive: true });

  const tools = await json(path.join(source, "Sources/App/tools.json"));
  await writeFile(path.join(output, "app.json"), `${JSON.stringify({ build, bundleId, tools })}\n`);
  console.log(`${bundleId} ${build}: ${size} bytes, sha256 ${await sha256File(archive)}`);
}

const known = (await readdir(path.join(repository, "plugins"))).filter((id) =>
  id.startsWith("apple-"),
);
const unknown = positionals.filter((id) => !known.includes(id));
if (unknown.length > 0) throw new Error(`${unknown.join(", ")}: no such Mac plugin.\n${usage}`);
if (signed && !values["skip-notarization"])
  requireSafeCaller(repository, await minimumDesktopVersion());
for (const id of positionals.length > 0 ? positionals : known) await build(id);
