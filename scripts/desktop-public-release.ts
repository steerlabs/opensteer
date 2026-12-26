import { createHash } from "node:crypto";
import { constants, createReadStream, realpathSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sha256File } from "@opensteer/shared/fileDigest";
import { z } from "zod";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
// Match electron-builder exactly: its blockmap format is consumed by electron-updater.
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap.js";
import { runBounded } from "./command-runner.js";
import {
  COMBINED_PLATFORMS,
  LEGACY_PLATFORMS,
  WINDOWS_BLOCKMAP_NAME,
  WINDOWS_INSTALLER_NAME,
  platformsOf,
  samePlatforms,
  windowsAssetsFor,
  windowsFeedName,
} from "./release-platforms.cjs";

export const signedAppFeedURL = "https://github.com/steerlabs/opensteer";
export const publicFeedURL = "https://github.com/steerlabs/opensteer#latest";
const publicDownloadBase = "https://github.com/steerlabs/opensteer/releases/download";
const channelSchema = z.enum(["stable", "beta"]);
type Channel = z.infer<typeof channelSchema>;
function channelConfig(channel: Channel) {
  const beta = channel === "beta";
  return {
    app: "Opensteer.app",
    productName: beta ? "Opensteer (Beta)" : "Opensteer",
    bundleId: "com.opensteer.opensteer",
    zip: "Opensteer-mac-arm64.zip",
    metadata: beta ? "insider-mac.yml" : "latest-mac.yml",
    feed: beta ? "https://github.com/steerlabs/opensteer#insider" : publicFeedURL,
    cache: "opensteer-updater",
    tag: (version: string) => (beta ? `v${version}-insider` : `desktop-v${version}`),
    title: (version: string) => (beta ? `Opensteer ${version}` : `Opensteer ${version} (Alpha)`),
  };
}
const versionSchema = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
const tagSchema = z.string().regex(/^(?:desktop-v\d+\.\d+\.\d+|v\d+\.\d+\.\d+-insider)$/u);
const repoSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
const absolutePath = z
  .string()
  .refine(
    (value) =>
      path.isAbsolute(value) && path.resolve(value) === value && value !== path.parse(value).root,
    "Use a normalized absolute non-root path",
  );
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceShaSchema = z.string().regex(/^[a-f0-9]{40}$/u);
/** Whether a platform list ships Windows; refuses any list but Mac-only or Mac and Windows. */
function shipsWindows(platforms: readonly string[]): boolean {
  if (samePlatforms(platforms, COMBINED_PLATFORMS)) return true;
  if (samePlatforms(platforms, LEGACY_PLATFORMS)) return false;
  throw new Error(`Unsupported release platforms ${JSON.stringify(platforms)}`);
}
export function assetsFor(
  channel: Channel,
  platforms: readonly string[] = LEGACY_PLATFORMS,
  home = false,
): string[] {
  const config = channelConfig(channel);
  return [
    config.zip,
    `${config.zip}.blockmap`,
    config.metadata,
    ...(shipsWindows(platforms) ? windowsAssetsFor(channel) : []),
    ...(channel === "stable" ? ["install.sh"] : []),
    ...(home ? [HOME_INSTALLER_NAME] : []),
    "SHA256SUMS",
  ];
}
/** The installer a Cloud Computer's machine runs, one self-contained script. */
export const HOME_INSTALLER_NAME = "opensteer-home.sh";
/**
 * GitHub's signature under release.json: which workflow, on which branch, drafted it. It joins the
 * finished draft, so no manifest can name it. The Account gives Cloud Computers no release
 * without it (apps/control-plane/src/cloud-computers/home-release-follower.ts).
 */
export const PROOF_NAME = "release.json.sigstore.json";
const homeImage = z
  .string()
  .regex(
    /^ghcr\.io\/steerlabs\/opensteer-home-(?:host|gateway|channel-runtime):\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/u,
  );
/**
 * What a Cloud Computer's Home runs, by version and digest. Its tasks run on another machine and its
 * browser is hosted, so the Runner's image and the browser's are not among them.
 */
const homeSchema = z.strictObject({
  images: z.strictObject({
    host: homeImage,
    gateway: homeImage,
    "channel-runtime": homeImage,
  }),
  // What it takes to bring this Home back from a copy: its newest database step and its PostgreSQL.
  // Absent in a Stable made from an insider that did not say. No Cloud Computer is given such a one.
  restore: z
    .strictObject({
      database: z.string().regex(/^\d{4}_[a-z0-9_]+$/u),
      postgres: z.string().regex(/^postgres:[\w.-]+@sha256:[0-9a-f]{64}$/u),
    })
    .optional(),
});
function namesHomeImages(home: z.infer<typeof homeSchema>, version: string) {
  const images = Object.entries(home.images);
  return (
    images.every(([name, image]) =>
      image.startsWith(`ghcr.io/steerlabs/opensteer-home-${name}:${version}@`),
    ) && new Set(images.map(([, image]) => image.split("@")[1])).size === images.length
  );
}
const macInstallSnippet =
  "```sh\ncurl -fsSL https://github.com/steerlabs/opensteer/releases/latest/download/install.sh | sh\n```";
/** Release notes; a Mac-only release keeps the exact text `prepare` writes. */
export function notesFor(
  channel: Channel,
  platforms: readonly string[] = LEGACY_PLATFORMS,
  extraNotes = "",
): string {
  const kind = channel === "beta" ? "a beta" : "an alpha";
  const base = shipsWindows(platforms)
    ? `This is ${kind} release of Opensteer for Apple silicon Macs and Windows x64.` +
      (channel === "stable"
        ? `\n\nOn a Mac, install it from Terminal:\n\n${macInstallSnippet}`
        : "") +
      `\n\nOn Windows, download and run \`${WINDOWS_INSTALLER_NAME}\`.`
    : `This is ${kind} release of Opensteer for Apple silicon Macs.` +
      (channel === "stable" ? `\n\n${macInstallSnippet}` : "");
  return base + (extraNotes ? `\n\n${extraNotes.trim()}` : "");
}
export const assetNames = [
  "Opensteer-mac-arm64.zip",
  "Opensteer-mac-arm64.zip.blockmap",
  "latest-mac.yml",
  "install.sh",
  "SHA256SUMS",
] as const;
export const manifestSchema = z
  .strictObject({
    launchCheck: z.literal("passed").optional(),
    channel: channelSchema,
    prerelease: z.boolean(),
    tag: tagSchema,
    title: z.string(),
    notes: z.string(),
    version: versionSchema,
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
    // Absent on a Mac-only release; a release that ships Windows names both platforms.
    platforms: z.tuple([z.literal("mac-arm64"), z.literal("win-x64")]).optional(),
    // Absent when its images were not built: such a release is not offered to Cloud Computers.
    home: homeSchema.optional(),
    assets: z.record(z.string(), hashSchema),
    feedURL: z.string().url(),
    privateFeed: z.boolean(),
  })
  .superRefine((manifest, ctx) => {
    const config = channelConfig(manifest.channel);
    if (
      manifest.tag !== config.tag(manifest.version) ||
      manifest.title !== config.title(manifest.version) ||
      manifest.prerelease !== (manifest.channel === "beta")
    )
      ctx.addIssue({
        code: "custom",
        message: "Manifest channel/tag/title/version/prerelease disagree",
      });
    if (
      Object.keys(manifest.assets).sort().join("\n") !==
      assetsFor(manifest.channel, platformsOf(manifest), manifest.home !== undefined)
        .sort()
        .join("\n")
    )
      ctx.addIssue({ code: "custom", message: "Manifest assets disagree with channel" });
    if (manifest.home && !namesHomeImages(manifest.home, manifest.version))
      ctx.addIssue({ code: "custom", message: "Home images disagree with version" });
    if (manifest.feedURL !== config.feed && !manifest.privateFeed)
      ctx.addIssue({ code: "custom", message: "Private feed must be marked private" });
  });
type Manifest = z.infer<typeof manifestSchema>;
/** Every file of a release, its manifest among them. */
export const releaseFiles = (manifest: Manifest) => [
  ...assetsFor(manifest.channel, platformsOf(manifest), manifest.home !== undefined),
  "release.json",
];
type Run = typeof runBounded;
export const releaseSchema = z.object({
  id: z.number().int(),
  draft: z.boolean(),
  immutable: z.boolean().optional(),
  prerelease: z.boolean(),
  tag_name: z.string(),
  target_commitish: z.string(),
  name: z
    .string()
    .nullable()
    .transform((value) => value ?? ""),
  body: z
    .string()
    .nullable()
    .transform((value) => value ?? ""),
  assets: z.array(z.object({ name: z.string() })),
});

export function downloadBase(value: string): string {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
  )
    throw new Error("Download base requires HTTPS, or loopback HTTP for tests");
  return url.href.replace(/\/$/u, "");
}

export async function prepare(
  input: {
    launchCheckPassed?: boolean;
    releaseDate?: string;
    blockmap?: string;
    channel: Channel;
    appZip: string;
    version: string;
    sourceSha: string;
    out: string;
    downloadBase?: string;
    allowPrivateFeed?: boolean;
    notesFile?: string;
  },
  run: Run = runBounded,
): Promise<Manifest> {
  const channel = channelSchema.parse(input.channel);
  const config = channelConfig(channel);
  const names = assetsFor(channel);
  const appZip = absolutePath.parse(input.appZip);
  const out = absolutePath.parse(input.out);
  const version = versionSchema.parse(input.version);
  const sourceSha = z
    .string()
    .regex(/^[a-f0-9]{40}$/u)
    .parse(input.sourceSha);
  const base = downloadBase(input.downloadBase ?? publicDownloadBase);
  if (process.platform !== "darwin") throw new Error("Preparing a Mac release requires macOS");
  const temp = await mkdtemp(path.join(tmpdir(), "opensteer-public-release-"));
  const command: Run = (exe, args, options) => run(exe, args, { timeoutMs: 180_000, ...options });
  try {
    // Freeze the input so validation and the output asset always cover identical bytes.
    const frozen = path.join(temp, "application.zip");
    await copyFile(appZip, frozen);
    const entries = await command("unzip", ["-Z1", frozen]);
    if (
      entries.split("\n").some((entry) => entry.startsWith("/") || entry.split("/").includes(".."))
    )
      throw new Error("Unsafe archive paths");
    const extracted = path.join(temp, "extracted");
    await mkdir(extracted);
    await command("ditto", ["-x", "-k", frozen, extracted]);
    const apps = (await readdir(extracted)).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1 || apps[0] !== config.app)
      throw new Error(`Archive must contain exactly one top-level ${config.app}`);
    const app = path.join(extracted, config.app);
    if (!(await lstat(app)).isDirectory())
      throw new Error("App must be a directory, not a symlink");
    const plist = async (key: string) =>
      (
        await command("/usr/libexec/PlistBuddy", [
          "-c",
          `Print :${key}`,
          path.join(app, "Contents/Info.plist"),
        ])
      ).replace(/\r?\n$/u, "");
    if ((await plist("CFBundleIdentifier")) !== config.bundleId) throw new Error("Wrong bundle id");
    if (
      (await plist("CFBundleShortVersionString")) !== version ||
      (await plist("CFBundleVersion")) !== version
    )
      throw new Error("Bundle versions disagree");
    if ((await plist("CFBundleName")) !== config.productName) throw Error("Wrong product name");
    if ((await plist("OpensteerSourceRevision")) !== sourceSha)
      throw new Error("Source revision disagrees");
    const embeddedFeed = await plist("OpensteerUpdateFeed");
    if (embeddedFeed !== signedAppFeedURL && !input.allowPrivateFeed)
      throw new Error("Signed app feed must be channel-neutral");
    const feedURL = config.feed;
    z.string().url().parse(feedURL);
    let privateFeed = embeddedFeed !== signedAppFeedURL || base !== publicDownloadBase;
    if (privateFeed && !input.allowPrivateFeed)
      throw new Error("Private feed/download base requires --allow-private-feed");
    const updater = z
      .strictObject({
        provider: z.literal("github"),
        owner: z.literal("steerlabs"),
        repo: z.literal("opensteer"),
        host: z.string().min(1).optional(),
        updaterCacheDirName: z.literal(config.cache),
      })
      .parse(
        parseYaml(await readFile(path.join(app, "Contents/Resources/app-update.yml"), "utf8")),
      );
    if (updater.host !== undefined && !input.allowPrivateFeed)
      throw new Error("Private updater host requires --allow-private-feed");
    privateFeed ||= updater.host !== undefined;
    const executable = await plist("CFBundleExecutable");
    if (executable !== "Opensteer") throw new Error("Invalid bundle executable");
    if (
      (await command("lipo", ["-archs", path.join(app, "Contents/MacOS", executable)])).trim() !==
      "arm64"
    )
      throw new Error("App must be arm64 only");
    await command("codesign", ["--verify", "--deep", "--strict", app]);
    // codesign writes its identity to stderr; PlistBuddy cannot inspect signing metadata.
    const identityPath = path.join(temp, "identity");
    await command("codesign", ["-dv", "--verbose=4", app], { outputFile: identityPath });
    if (
      !(await readFile(identityPath, "utf8")).split(/\r?\n/u).includes("TeamIdentifier=B47U2LLKHW")
    )
      throw new Error("Wrong signing team");
    await command("xcrun", ["stapler", "validate", app]);
    await command("spctl", ["--assess", "--type", "execute", app]);
    const tag = config.tag(version);
    const extraNotes = input.notesFile
      ? await readFile(absolutePath.parse(input.notesFile), "utf8")
      : "";
    const notes =
      (channel === "beta"
        ? "This is a beta release of Opensteer for Apple silicon Macs."
        : "This is an alpha release of Opensteer for Apple silicon Macs.\n\n```sh\ncurl -fsSL https://github.com/steerlabs/opensteer/releases/latest/download/install.sh | sh\n```") +
      (extraNotes ? `\n\n${extraNotes.trim()}` : "");
    // mkdir without recursive deliberately refuses to overwrite prior release evidence.
    await mkdir(out);
    const zip = path.join(out, config.zip);
    await copyFile(frozen, zip);
    if (channel === "stable")
      await copyFile(
        fileURLToPath(new URL("./install.sh", import.meta.url)),
        path.join(out, "install.sh"),
      );
    const { sha512, size } = await buildBlockMap(
      zip,
      "gzip",
      path.join(out, `${config.zip}.blockmap`),
    );
    if (input.blockmap) await copyFile(input.blockmap, path.join(out, `${config.zip}.blockmap`));
    // GitHubProvider prepends its release-download path, including on private hosts.
    const url = config.zip;
    await writeFile(
      path.join(out, config.metadata),
      stringifyYaml({
        version: version + (channel === "beta" ? "-insider" : ""),
        files: [{ url, sha512, size }],
        path: url,
        sha512,
        releaseDate: input.releaseDate ?? new Date().toISOString(),
        releaseName: config.title(version),
      }),
    );
    const hashes = await Promise.all(
      names
        .filter((name) => name !== "SHA256SUMS")
        .map(async (name) => [name, await sha256File(path.join(out, name))] as const),
    );
    await writeFile(
      path.join(out, "SHA256SUMS"),
      hashes.map(([name, hash]) => `${hash}  ${name}\n`).join(""),
    );
    const assets = Object.fromEntries([
      ...hashes,
      ["SHA256SUMS", await sha256File(path.join(out, "SHA256SUMS"))],
    ]);
    const manifest = manifestSchema.parse({
      ...(input.launchCheckPassed ? { launchCheck: "passed" } : {}),
      tag,
      title: config.title(version),
      channel,
      prerelease: channel === "beta",
      notes,
      version,
      sourceSha,
      assets,
      feedURL,
      privateFeed,
    });
    await writeFile(path.join(out, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/**
 * `windows.json`: what the Windows release job proves about its three assets. It is never a
 * release by itself; `merge` folds it into the Mac part's release.json.
 */
export const windowsPartManifestSchema = z
  .strictObject({
    platform: z.literal("win-x64"),
    channel: channelSchema,
    version: versionSchema,
    sourceSha: sourceShaSchema,
    launchCheck: z.literal("passed"),
    privateFeed: z.boolean(),
    publisherName: z
      .string()
      .min(1)
      .refine((value) => value.trim() === value, "Publisher name has surrounding whitespace"),
    assets: z.record(z.string(), hashSchema),
  })
  .superRefine((part, ctx) => {
    if (
      Object.keys(part.assets).sort().join("\n") !==
      windowsAssetsFor(part.channel).sort().join("\n")
    )
      ctx.addIssue({ code: "custom", message: "Windows assets disagree with channel" });
  });
type WindowsPartManifest = z.infer<typeof windowsPartManifestSchema>;

/** Reads Authenticode signatures for files in order; PowerShell's Get-AuthenticodeSignature by default. */
export type AuthenticodeSignatureReader = (
  files: readonly string[],
  env: NodeJS.ProcessEnv,
) => readonly import("../apps/desktop/scripts/windows-signing.cjs").AuthenticodeSignature[];
/** electron-updater's own installer check: resolves null when it would install the file. */
export type UpdaterSignatureVerifier = (
  publisherNames: string[],
  file: string,
) => Promise<string | null>;
export interface WindowsPreparationTools {
  /** Tests run the Windows preparation elsewhere with fakes for every Windows tool. */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** A full 7-Zip, which reads NSIS installers (the standalone 7za does not). */
  sevenZip?: string;
  readSignatures?: AuthenticodeSignatureReader;
  verifyUpdaterSignature?: UpdaterSignatureVerifier;
  readAsarFile?: (archive: string, file: string) => Buffer;
}
const scriptRequire = createRequire(import.meta.url);
// The packaged app's own dependencies, as the desktop workspace resolves them.
const desktopRequire = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
function defaultWindowsSigningModule() {
  return scriptRequire(
    "../apps/desktop/scripts/windows-signing.cjs",
  ) as typeof import("../apps/desktop/scripts/windows-signing.cjs");
}
function defaultUpdaterSignatureVerifier(): UpdaterSignatureVerifier {
  const { verifySignature } = desktopRequire(
    "electron-updater/out/windowsExecutableCodeSignatureVerifier.js",
  ) as {
    verifySignature: (
      publisherNames: string[],
      file: string,
      logger: Record<"info" | "warn" | "error" | "debug", (message: unknown) => void>,
    ) => Promise<string | null>;
  };
  const quiet = () => {};
  const report = (message: unknown) => console.error(message);
  return (publisherNames, file) =>
    verifySignature(publisherNames, file, {
      info: quiet,
      debug: quiet,
      warn: report,
      error: report,
    });
}
function defaultAsarReader(archive: string, file: string): Buffer {
  const { extractFile } = desktopRequire("@electron/asar") as {
    extractFile: (archive: string, file: string) => Buffer;
  };
  return extractFile(archive, file);
}
function defaultSevenZip(env: NodeJS.ProcessEnv): string {
  const programFiles =
    Object.entries(env)
      .find(([key]) => key.toUpperCase() === "PROGRAMFILES")?.[1]
      ?.trim() || "C:\\Program Files";
  return path.join(programFiles, "7-Zip", "7z.exe");
}
async function requireRegularFile(file: string, label: string) {
  const status = await lstat(file).catch(() => undefined);
  if (!status?.isFile()) throw new Error(`${label} must be a regular file: ${file}`);
}
/** Every PE file extracted from the NSIS payload, sorted deterministically; refuses symlinks. */
async function extractedWindowsPrograms(directory: string): Promise<string[]> {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink())
      throw new Error(`Unexpected symlink in extracted Windows payload: ${entryPath}`);
    if (entry.isDirectory()) {
      files.push(...(await extractedWindowsPrograms(entryPath)));
      continue;
    }
    if (!/\.(?:exe|dll|node)$/iu.test(entry.name)) continue;
    if (!entry.isFile()) throw new Error(`${entryPath} must be a regular file`);
    files.push(entryPath);
  }
  return files;
}
async function sha512File(file: string): Promise<{ sha512: string; size: number }> {
  const hash = createHash("sha512");
  let size = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha512: hash.digest("base64"), size };
}
/** The entry paths of a 7-Zip technical listing; refuses absolute and parent paths. */
async function archiveEntries(sevenZip: string, archive: string, command: Run) {
  const lines = (await command(sevenZip, ["l", "-slt", "--", archive])).split(/\r?\n/u);
  const start = lines.indexOf("----------");
  if (start < 0) throw new Error(`Unreadable archive listing: ${path.basename(archive)}`);
  const entries = lines
    .slice(start + 1)
    .flatMap((line) => /^Path = (.+)$/u.exec(line)?.[1] ?? [])
    .map((raw) => ({ raw, path: raw.replaceAll("\\", "/") }));
  if (
    entries.some(
      ({ path: entry }) =>
        entry.startsWith("/") || /^[A-Za-z]:/u.test(entry) || entry.split("/").includes(".."),
    )
  )
    throw new Error(`Unsafe archive paths in ${path.basename(archive)}`);
  return entries;
}
const windowsFeedSchema = (packageVersion: string) =>
  z.object({
    version: z.literal(packageVersion),
    files: z.tuple([
      z.object({
        url: z.literal(WINDOWS_INSTALLER_NAME),
        sha512: z.string().min(1),
        size: z.number().int().positive(),
      }),
    ]),
    path: z.literal(WINDOWS_INSTALLER_NAME).optional(),
    sha512: z.string().min(1),
  });
function windowsPackageVersion(channel: Channel, version: string) {
  return version + (channel === "beta" ? "-insider" : "");
}

export async function extractWindowsInstallerPayload(
  input: {
    readonly installer: string;
    readonly temp: string;
    readonly sevenZip?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
  run: Run = runBounded,
): Promise<{
  readonly app: string;
  readonly executable: string;
  readonly resources: string;
  readonly orderedPrograms: readonly string[];
}> {
  const env = input.env ?? process.env;
  const sevenZip = input.sevenZip ?? defaultSevenZip(env);
  const command: Run = (exe, args, options) => run(exe, args, { timeoutMs: 600_000, ...options });
  const packages = (await archiveEntries(sevenZip, input.installer, command)).filter(
    ({ path: entry }) => /^\$PLUGINSDIR\/app-[^/]+\.7z$/u.test(entry),
  );
  if (packages.length !== 1 || packages[0]!.path !== "$PLUGINSDIR/app-64.7z")
    throw new Error("The installer must carry exactly one x64 app package");
  const nsis = path.join(input.temp, "installer");
  await mkdir(nsis);
  await command(sevenZip, ["e", "-y", `-o${nsis}`, "--", input.installer, packages[0]!.raw]);
  const appPackage = path.join(nsis, "app-64.7z");
  await requireRegularFile(appPackage, "The installer's app package");
  await archiveEntries(sevenZip, appPackage, command);
  const app = path.join(input.temp, "app");
  await mkdir(app);
  await command(sevenZip, ["x", "-y", `-o${app}`, "--", appPackage]);
  const executable = path.join(app, "Opensteer.exe");
  await requireRegularFile(executable, "The installed executable");
  const resources = path.join(app, "resources");
  const extracted = await extractedWindowsPrograms(app);
  const orderedPrograms = [executable, ...extracted.filter((file) => file !== executable)];
  return { app, executable, resources, orderedPrograms };
}

export async function verifyWindowsAppArchive(input: {
  readonly resources: string;
  readonly channel: Channel;
  readonly version: string;
  readonly sourceSha: string;
  readonly readAsarFile?: (archive: string, file: string) => Buffer;
}): Promise<void> {
  const channel = channelSchema.parse(input.channel);
  const version = versionSchema.parse(input.version);
  const sourceSha = sourceShaSchema.parse(input.sourceSha);
  const packageVersion = windowsPackageVersion(channel, version);
  const readAsarFile = input.readAsarFile ?? defaultAsarReader;
  const asar = path.join(input.resources, "app.asar");
  await requireRegularFile(asar, "The app archive");
  const manifest = z
    .object({
      name: z.literal("opensteer"),
      version: z.string(),
      opensteerBuild: z.object({ version: z.string(), sourceRevision: z.string() }),
    })
    .parse(JSON.parse(readAsarFile(asar, "package.json").toString("utf8")));
  if (manifest.version !== packageVersion || manifest.opensteerBuild.version !== version)
    throw new Error("App versions disagree");
  if (manifest.opensteerBuild.sourceRevision !== sourceSha)
    throw new Error("Source revision disagrees");
}

export async function verifyWindowsUpdateFiles(input: {
  readonly installer: string;
  readonly feed: string;
  readonly blockmap?: string;
  readonly blockmapOut: string;
  readonly channel: Channel;
  readonly version: string;
}): Promise<{ readonly sha512: string; readonly size: number }> {
  const channel = channelSchema.parse(input.channel);
  const version = versionSchema.parse(input.version);
  const packageVersion = windowsPackageVersion(channel, version);
  const { sha512, size } = await buildBlockMap(input.installer, "gzip", input.blockmapOut);
  if (input.blockmap && !(await readFile(input.blockmap)).equals(await readFile(input.blockmapOut)))
    throw new Error("The supplied blockmap is not the installer's");
  const built = windowsFeedSchema(packageVersion).parse(
    parseYaml(await readFile(input.feed, "utf8")),
  );
  if (built.sha512 !== sha512 || built.files[0].sha512 !== sha512 || built.files[0].size !== size)
    throw new Error("The updater feed does not describe this installer");
  return { sha512, size };
}

/**
 * Freezes the signed NSIS installer into a new directory and proves, on those exact bytes and
 * on the app they install, what the Mac `prepare` proves of its archive: signature and
 * publisher, the app's version and source, its public update feed, and the updater metadata.
 * Writes the installer, its blockmap, the channel's feed and `windows.json`.
 */
export async function prepareWindows(
  input: {
    launchCheckPassed?: boolean;
    releaseDate?: string;
    blockmap?: string;
    channel: Channel;
    installer: string;
    feed: string;
    version: string;
    sourceSha: string;
    out: string;
    publisherName?: string;
    allowPrivateFeed?: boolean;
  },
  run: Run = runBounded,
  tools: WindowsPreparationTools = {},
): Promise<WindowsPartManifest> {
  const channel = channelSchema.parse(input.channel);
  const config = channelConfig(channel);
  const version = versionSchema.parse(input.version);
  const sourceSha = sourceShaSchema.parse(input.sourceSha);
  const installer = absolutePath.parse(input.installer);
  const feed = absolutePath.parse(input.feed);
  const out = absolutePath.parse(input.out);
  const env = tools.env ?? process.env;
  const publisherInput = input.publisherName ?? env.OPENSTEER_WINDOWS_PUBLISHER_NAME;
  if (!publisherInput?.trim())
    throw new Error(
      "Name the Authenticode publisher (--publisher-name or OPENSTEER_WINDOWS_PUBLISHER_NAME)",
    );
  const publisherName = publisherInput.trim();
  if ((tools.platform ?? process.platform) !== "win32")
    throw new Error("Preparing a Windows release requires Windows");
  if (!input.launchCheckPassed)
    throw new Error("Set --launch-check-passed only after the launch check passed");
  if (path.basename(installer) !== WINDOWS_INSTALLER_NAME)
    throw new Error(`The installer must be ${WINDOWS_INSTALLER_NAME}`);
  if (path.extname(feed) !== ".yml") throw new Error("The updater feed must be a .yml file");
  await requireRegularFile(installer, "The installer");
  await requireRegularFile(feed, "The updater feed");
  if (input.blockmap) await requireRegularFile(absolutePath.parse(input.blockmap), "The blockmap");
  const packageVersion = windowsPackageVersion(channel, version);
  const sevenZip = tools.sevenZip ?? defaultSevenZip(env);
  const { verifyWindowsSignatures, verifyWindowsPackageSignatures } = defaultWindowsSigningModule();
  const verifyUpdaterSignature = tools.verifyUpdaterSignature ?? defaultUpdaterSignatureVerifier();
  const readAsarFile = tools.readAsarFile ?? defaultAsarReader;
  const checkUpdaterSignature = async (file: string) => {
    // The installed app's updater refuses a downloaded installer this check rejects.
    const refusal = await verifyUpdaterSignature([publisherName], file);
    if (refusal !== null)
      throw new Error(`The updater would refuse ${path.basename(file)}: ${refusal}`);
  };
  const signed = async (file: string) => {
    verifyWindowsSignatures([file], {
      expectedPublisher: publisherName,
      requireTimestamp: true,
      env,
      ...(tools.readSignatures ? { read: tools.readSignatures } : {}),
    });
    await checkUpdaterSignature(file);
  };
  // Canonicalize Win32 8.3 short paths (e.g. `RUNNER~1`) so electron-updater's
  // `Get-AuthenticodeSignature` LiteralPath comparison matches the extracted path verbatim.
  const temp = realpathSync.native(
    await mkdtemp(path.join(tmpdir(), "opensteer-windows-release-")),
  );
  let created = false;
  try {
    // mkdir without recursive deliberately refuses to overwrite prior release evidence.
    await mkdir(out);
    created = true;
    const canonicalOut = realpathSync.native(out);
    // Freeze the input first, so every check below and the asset cover identical bytes.
    const frozen = path.join(canonicalOut, WINDOWS_INSTALLER_NAME);
    await copyFile(installer, frozen, constants.COPYFILE_EXCL);
    await signed(frozen);
    const { app, executable, resources, orderedPrograms } = await extractWindowsInstallerPayload(
      { installer: frozen, temp, sevenZip, env },
      run,
    );
    // NSIS adds `resources/elevate.exe` after electron-builder's `afterSign` hook, so check
    // every PE file the installer actually unpacks against its pinned publisher (release identity
    // or pinned upstream vendor DN) in one Authenticode run. `launch-tooling` runs from `main`
    // HEAD while Stable promotions rebuild an older Insider commit, so allowlisted paths also
    // accept the Desktop release identity here without lowering trust.
    verifyWindowsPackageSignatures(app, [...orderedPrograms], {
      expectedPublisher: publisherName,
      requireTimestamp: true,
      allowReleaseIdentityForUpstream: true,
      env,
      ...(tools.readSignatures ? { read: tools.readSignatures } : {}),
    });
    await checkUpdaterSignature(executable);
    await requireRegularFile(path.join(resources, "app-update.yml"), "The updater configuration");
    const updater = z
      .strictObject({
        provider: z.literal("github"),
        owner: z.literal("steerlabs"),
        repo: z.literal("opensteer"),
        host: z.string().min(1).optional(),
        publisherName: z.tuple([z.literal(publisherName)]),
        updaterCacheDirName: z.literal(config.cache),
      })
      .parse(parseYaml(await readFile(path.join(resources, "app-update.yml"), "utf8")));
    if (updater.host !== undefined && !input.allowPrivateFeed)
      throw new Error("Private updater host requires --allow-private-feed");
    const privateFeed = updater.host !== undefined;
    await verifyWindowsAppArchive({ resources, channel, version, sourceSha, readAsarFile });
    const blockmap = path.join(canonicalOut, WINDOWS_BLOCKMAP_NAME);
    const { sha512, size } = await verifyWindowsUpdateFiles({
      installer: frozen,
      feed,
      ...(input.blockmap ? { blockmap: input.blockmap } : {}),
      blockmapOut: blockmap,
      channel,
      version,
    });
    // GitHubProvider prepends its release-download path, including on private hosts.
    await writeFile(
      path.join(canonicalOut, windowsFeedName(channel)),
      stringifyYaml({
        version: packageVersion,
        files: [{ url: WINDOWS_INSTALLER_NAME, sha512, size }],
        path: WINDOWS_INSTALLER_NAME,
        sha512,
        releaseDate: input.releaseDate ?? new Date().toISOString(),
        releaseName: config.title(version),
      }),
    );
    const assets = Object.fromEntries(
      await Promise.all(
        windowsAssetsFor(channel).map(
          async (name) => [name, await sha256File(path.join(canonicalOut, name))] as const,
        ),
      ),
    );
    const part = windowsPartManifestSchema.parse({
      platform: "win-x64",
      channel,
      version,
      sourceSha,
      launchCheck: "passed",
      privateFeed,
      publisherName,
      assets,
    });
    await writeFile(path.join(canonicalOut, "windows.json"), `${JSON.stringify(part, null, 2)}\n`);
    return part;
  } catch (error) {
    // Only a directory this call created: a refused installer leaves no release evidence.
    if (created) await rm(out, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Exactly these names, each a regular file (never a link or directory). */
async function requireExactDirectory(dir: string, names: readonly string[]) {
  const entries = await readdir(dir, { withFileTypes: true });
  if (
    entries
      .map((entry) => entry.name)
      .sort()
      .join("\n") !== [...names].sort().join("\n") ||
    entries.some((entry) => !entry.isFile())
  )
    throw new Error(`Unexpected or missing release files in ${dir}`);
}

/**
 * Folds the checked Mac release directory and the checked Windows part into one new release
 * directory: every asset is copied, re-hashed and recorded in a fresh SHA256SUMS and a
 * release.json that names both platforms. Runs anywhere; it trusts only recorded hashes.
 */
export async function mergePreparedReleases(input: {
  macDir: string;
  windowsDir: string;
  out: string;
}): Promise<Manifest> {
  const macDir = absolutePath.parse(input.macDir);
  const windowsDir = absolutePath.parse(input.windowsDir);
  const out = absolutePath.parse(input.out);
  const mac = manifestSchema.parse(
    JSON.parse(await readFile(path.join(macDir, "release.json"), "utf8")),
  );
  if (mac.platforms !== undefined) throw new Error("The Mac part must be a Mac-only release");
  if (mac.launchCheck !== "passed")
    throw new Error("The Mac part lacks passed launch-check evidence");
  await requireExactDirectory(macDir, [...assetsFor(mac.channel), "release.json"]);
  await verifyAssets(macDir, mac);
  const windows = windowsPartManifestSchema.parse(
    JSON.parse(await readFile(path.join(windowsDir, "windows.json"), "utf8")),
  );
  await requireExactDirectory(windowsDir, [...windowsAssetsFor(windows.channel), "windows.json"]);
  for (const [name, hash] of Object.entries(windows.assets))
    if ((await sha256File(path.join(windowsDir, name))) !== hash)
      throw new Error(`Windows asset differs: ${name}`);
  if (
    windows.channel !== mac.channel ||
    windows.version !== mac.version ||
    windows.sourceSha !== mac.sourceSha ||
    windows.privateFeed !== mac.privateFeed
  )
    throw new Error("Mac and Windows parts disagree on channel/version/source/feed");
  const installer = await sha512File(path.join(windowsDir, WINDOWS_INSTALLER_NAME));
  const feed = windowsFeedSchema(windowsPackageVersion(mac.channel, mac.version))
    .extend({ releaseName: z.literal(channelConfig(mac.channel).title(mac.version)) })
    .parse(parseYaml(await readFile(path.join(windowsDir, windowsFeedName(mac.channel)), "utf8")));
  if (
    feed.sha512 !== installer.sha512 ||
    feed.files[0].sha512 !== installer.sha512 ||
    feed.files[0].size !== installer.size
  )
    throw new Error("The Windows feed does not describe its installer");
  // Notes `prepare --notes-file` appended to the Mac-only text carry over unchanged.
  const macNotes = notesFor(mac.channel, LEGACY_PLATFORMS);
  const extra = mac.notes.slice(macNotes.length);
  if (!mac.notes.startsWith(macNotes) || (extra !== "" && !extra.startsWith("\n\n")))
    throw new Error("The Mac part's notes are not the Mac release notes");
  const recorded: Record<string, string> = { ...mac.assets, ...windows.assets };
  return writeRelease(
    out,
    {
      ...mac,
      platforms: [...COMBINED_PLATFORMS],
      notes: notesFor(mac.channel, COMBINED_PLATFORMS) + extra,
    },
    assetsFor(mac.channel, COMBINED_PLATFORMS),
    (name) => ({ dir: windows.assets[name] ? windowsDir : macDir, hash: recorded[name] }),
  );
}

/** Copies every file from where it was checked into a new directory and records it afresh. */
async function writeRelease(
  out: string,
  manifestInput: Omit<Manifest, "assets">,
  assets: readonly string[],
  from: (name: string) => { dir: string; hash: string | undefined },
): Promise<Manifest> {
  // mkdir without recursive deliberately refuses to overwrite prior release evidence.
  await mkdir(out);
  try {
    const hashes: Array<readonly [string, string]> = [];
    for (const name of assets) {
      if (name === "SHA256SUMS") continue;
      const source = from(name);
      await copyFile(path.join(source.dir, name), path.join(out, name), constants.COPYFILE_EXCL);
      const hash = await sha256File(path.join(out, name));
      if (hash !== source.hash) throw new Error(`Asset differs: ${name}`);
      hashes.push([name, hash]);
    }
    await writeFile(
      path.join(out, "SHA256SUMS"),
      hashes.map(([name, hash]) => `${hash}  ${name}\n`).join(""),
    );
    const manifest = manifestSchema.parse({
      ...manifestInput,
      assets: Object.fromEntries([
        ...hashes,
        ["SHA256SUMS", await sha256File(path.join(out, "SHA256SUMS"))],
      ]),
    });
    await verifyAssets(out, manifest);
    await writeFile(path.join(out, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
}

/** What .github/scripts/home-images.sh leaves beside the installer. */
const homePartSchema = z.strictObject({
  version: versionSchema,
  sourceSha: sourceShaSchema,
  ...homeSchema.shape,
  installerSha256: hashSchema,
});

/** Adds the Home's images, by name, and its installer to a checked release directory. */
export async function addHome(input: {
  dir: string;
  homeDir: string;
  out: string;
}): Promise<Manifest> {
  const dir = absolutePath.parse(input.dir);
  const homeDir = absolutePath.parse(input.homeDir);
  const out = absolutePath.parse(input.out);
  const apps = manifestSchema.parse(
    JSON.parse(await readFile(path.join(dir, "release.json"), "utf8")),
  );
  if (apps.home) throw new Error("This release already names its Home");
  await requireExactDirectory(dir, releaseFiles(apps));
  await verifyAssets(dir, apps);
  await requireExactDirectory(homeDir, [HOME_INSTALLER_NAME, "home.json"]);
  const home = homePartSchema.parse(
    JSON.parse(await readFile(path.join(homeDir, "home.json"), "utf8")),
  );
  if (home.version !== apps.version || home.sourceSha !== apps.sourceSha)
    throw new Error("The Home and the apps disagree on version/source");
  return writeRelease(
    out,
    { ...apps, home: { images: home.images, ...(home.restore ? { restore: home.restore } : {}) } },
    assetsFor(apps.channel, platformsOf(apps), true),
    (name) =>
      name === HOME_INSTALLER_NAME
        ? { dir: homeDir, hash: home.installerSha256 }
        : { dir, hash: apps.assets[name] },
  );
}

export async function verifyAssets(dir: string, manifest: Manifest) {
  for (const name of Object.keys(manifest.assets)) {
    if ((await sha256File(path.join(dir, name))) !== manifest.assets[name])
      throw new Error(`Asset differs: ${name}`);
  }
  const expectedSums = Object.entries(manifest.assets)
    .filter(([name]) => name !== "SHA256SUMS")
    .map(([name, hash]) => `${hash}  ${name}`)
    .sort()
    .join("\n");
  if (
    (await readFile(path.join(dir, "SHA256SUMS"), "utf8")).trim().split("\n").sort().join("\n") !==
    expectedSums
  )
    throw new Error("SHA256SUMS disagrees with release.json");
}
export function releaseManifest(
  release: z.infer<typeof releaseSchema>,
  manifest: Manifest,
): Manifest {
  if (
    release.body !== manifest.notes ||
    release.tag_name !== manifest.tag ||
    // Publication creates a missing tag at this target, so it must be the built source.
    release.target_commitish !== manifest.sourceSha ||
    release.name !== manifest.title ||
    release.prerelease !== manifest.prerelease ||
    release.assets
      .map((asset) => asset.name)
      .filter((name) => name !== PROOF_NAME)
      .sort()
      .join("\n") !== releaseFiles(manifest).sort().join("\n")
  )
    throw new Error("Release metadata/assets disagree with manifest");
  return manifest;
}
function checkChannel(manifest: Manifest, channel?: string) {
  if (channel !== undefined && channelSchema.parse(channel) !== manifest.channel)
    throw new Error("Requested channel disagrees with release.json channel");
}

export function publicGuard(repo: string, manifest: Manifest) {
  if (
    repo.toLowerCase() === "steerlabs/opensteer" &&
    (manifest.privateFeed || manifest.feedURL !== channelConfig(manifest.channel).feed)
  )
    throw new Error("Refusing a private feed in the public repository");
}
// A release that ships Windows carries its installer beside the Mac archive.
const releaseTransferTimeoutMs = 900_000;
async function verifyDraftAssets(repo: string, tag: string, run: Run, expectedBytes?: Buffer) {
  const temp = await mkdtemp(path.join(tmpdir(), "opensteer-draft-check-"));
  try {
    // Only the files the list names: a half-finished signature beside them must not stop a release.
    const download = ["release", "download", tag, "--repo", repo, "--dir", temp];
    const fetchFiles = (names: readonly string[]) =>
      run("gh", [...download, ...names.flatMap((name) => ["--pattern", name])], {
        timeoutMs: releaseTransferTimeoutMs,
      });
    await fetchFiles(["release.json"]);
    const bytes = await readFile(path.join(temp, "release.json"));
    if (expectedBytes && !bytes.equals(expectedBytes))
      throw new Error("Existing release.json differs");
    const manifest = manifestSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (manifest.tag !== tag) throw new Error("Manifest tag disagrees");
    await fetchFiles(Object.keys(manifest.assets));
    await verifyAssets(temp, manifest);
    return { manifest, bytes };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const releaseIdQuery =
  "query($owner:String!,$name:String!,$tag:String!){repository(owner:$owner,name:$name){release(tagName:$tag){databaseId}}}";

// GitHub's by-tag endpoint hides drafts; GraphQL names a draft's id as well. Releases
// grow with every push, so one is found by its tag, never by listing them all. An
// empty answer means no release, while a failed request throws: never create on an
// ambiguous error.
export async function findRelease(repo: string, tag: string, run: Run) {
  const [owner, name] = repo.split("/");
  const id = (
    await run("gh", [
      "api",
      "graphql",
      "-f",
      `query=${releaseIdQuery}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-f",
      `tag=${tag}`,
      "--jq",
      ".data.repository.release.databaseId",
    ])
  ).trim();
  if (!id) return undefined;
  return releaseSchema.parse(
    JSON.parse(
      await run("gh", ["api", `repos/${repo}/releases/${z.coerce.number().int().parse(id)}`]),
    ),
  );
}

const previewIdSchema = z.string().regex(/^[0-9]+-[0-9]+$/u);

export async function draft(
  dirInput: string,
  repoInput: string,
  run: Run = runBounded,
  channel?: string,
  options?: { readonly preview?: string },
) {
  const dir = absolutePath.parse(dirInput);
  const repo = repoSchema.parse(repoInput);
  const bytes = await readFile(path.join(dir, "release.json"));
  const manifest = manifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  checkChannel(manifest, channel);
  publicGuard(repo, manifest);
  await verifyAssets(dir, manifest);
  const previewId =
    options?.preview !== undefined ? previewIdSchema.parse(options.preview) : undefined;
  if (previewId && manifest.channel !== "beta") {
    throw new Error("Preview drafts are only supported for beta releases");
  }
  const releaseTag = previewId ? `preview-${manifest.tag}-${previewId}` : manifest.tag;
  const releaseTitle = previewId ? `Preview ${manifest.title} (${previewId})` : manifest.title;
  const existing = await findRelease(repo, releaseTag, run);
  if (existing) {
    if (previewId) {
      throw new Error(`Preview draft ${releaseTag} already exists`);
    }
    releaseManifest(existing, manifest);
    if (!existing.draft) throw new Error("Existing release differs or is already published");
    await verifyDraftAssets(repo, manifest.tag, run, bytes);
    return;
  }
  const notesDir = await mkdtemp(path.join(tmpdir(), "opensteer-release-notes-"));
  try {
    const notesPath = path.join(notesDir, "notes.md");
    await writeFile(notesPath, manifest.notes);
    await run(
      "gh",
      [
        "release",
        "create",
        releaseTag,
        "--repo",
        repo,
        "--draft",
        "--target",
        manifest.sourceSha,
        "--title",
        releaseTitle,
        "--notes-file",
        notesPath,
        ...(manifest.prerelease || previewId ? ["--prerelease", "--latest=false"] : []),
        ...releaseFiles(manifest).map((name) => path.join(dir, name)),
      ],
      { timeoutMs: releaseTransferTimeoutMs },
    );
  } finally {
    await rm(notesDir, { recursive: true, force: true });
  }
}

const channelTag = {
  stable: {
    pattern: /^desktop-v(.*)$/u,
    glob: "refs/tags/desktop-v*",
    refusal: "Stable version must be newer than every published Stable",
  },
  beta: {
    pattern: /^v(.*)-insider$/u,
    glob: "refs/tags/v*-insider",
    refusal: "Insider version must be newer than every published insider",
  },
} as const;
function requireNewer(channel: Channel, version: string, tags: readonly string[]) {
  const { pattern, refusal } = channelTag[channel];
  const next = versionSchema.parse(version).split(".").map(BigInt);
  for (const tag of tags) {
    const published = pattern.exec(tag)?.[1];
    if (published === undefined) continue;
    const previous = versionSchema.parse(published).split(".").map(BigInt);
    const difference =
      next.map((value, i) => value - previous[i]!).find((value) => value !== 0n) ?? 0n;
    if (difference <= 0n) throw new Error(refusal);
  }
}
export function requireNewerStable(version: string, tags: readonly string[]) {
  requireNewer("stable", version, tags);
}
// Beta takes the first eligible feed entry, so an older insider must never follow a newer one.
export function requireNewerInsider(version: string, tags: readonly string[]) {
  requireNewer("beta", version, tags);
}
// A draft gets its tag only when published, so a channel's tags are its published releases.
async function publishedTags(repo: string, channel: Channel, run: Run) {
  const refs = await run("git", [
    "ls-remote",
    "--tags",
    "--refs",
    `https://github.com/${repo}.git`,
    channelTag[channel].glob,
  ]);
  return refs.split("\n").flatMap((line) => line.split("\trefs/tags/")[1] ?? []);
}
async function headGuard(repo: string, channel: Channel, version: string, run: Run) {
  requireNewer(channel, version, await publishedTags(repo, channel, run));
}
/**
 * Once a channel has published Windows, its Windows updaters follow that channel: a newer
 * release without Windows would strand them, so it is refused. Runs after headGuard, which
 * has already checked every published tag of the channel parses.
 */
async function requireWindowsKept(repo: string, manifest: Manifest, run: Run) {
  if (platformsOf(manifest).includes("win-x64")) return;
  const { pattern } = channelTag[manifest.channel];
  let newest: { tag: string; version: bigint[] } | undefined;
  for (const tag of await publishedTags(repo, manifest.channel, run)) {
    const published = pattern.exec(tag)?.[1];
    if (published === undefined) continue;
    const version = versionSchema.parse(published).split(".").map(BigInt);
    const previous = newest?.version;
    if (
      !previous ||
      (version.map((value, i) => value - previous[i]!).find((value) => value !== 0n) ?? 0n) > 0n
    )
      newest = { tag, version };
  }
  if (!newest) return;
  const temp = await mkdtemp(path.join(tmpdir(), "opensteer-published-platforms-"));
  try {
    await run(
      "gh",
      [
        "release",
        "download",
        newest.tag,
        "--repo",
        repo,
        "--pattern",
        "release.json",
        "--dir",
        temp,
      ],
      { timeoutMs: 610_000 },
    );
    const published: unknown = JSON.parse(await readFile(path.join(temp, "release.json"), "utf8"));
    if (platformsOf(published).includes("win-x64"))
      throw new Error(
        `${newest.tag} already ships Windows x64; refusing to publish ${manifest.tag} without it`,
      );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function verifyInsiderProvenance(
  input: {
    repo: string;
    tag: string;
    sourceSha: string;
    version: string;
    /** The platforms the Stable ships, which must be exactly the insider's. */
    platforms?: readonly string[];
  },
  run: Run = runBounded,
) {
  const repo = repoSchema.parse(input.repo);
  const tag = tagSchema.parse(input.tag);
  const release = await findRelease(repo, tag, run);
  if (!release || release.draft || !release.prerelease || release.immutable !== true)
    throw new Error("Stable requires a published immutable insider");
  const temp = await mkdtemp(path.join(tmpdir(), "opensteer-provenance-"));
  try {
    await run("gh", ["release", "download", tag, "--repo", repo, "--dir", temp], {
      timeoutMs: releaseTransferTimeoutMs,
    });
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(temp, "release.json"), "utf8")),
    );
    releaseManifest(release, manifest);
    publicGuard(repo, manifest);
    if (
      manifest.channel !== "beta" ||
      manifest.launchCheck !== "passed" ||
      manifest.sourceSha !== input.sourceSha ||
      manifest.version !== input.version
    )
      throw new Error("Insider source/version/launch-check evidence disagree");
    if (!samePlatforms(platformsOf(manifest), input.platforms ?? LEGACY_PLATFORMS))
      throw new Error("Stable must ship exactly the platforms of its insider");
    await verifyAssets(temp, manifest);
    await headGuard(repo, "stable", manifest.version, run);
    return manifest;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function publish(
  repoInput: string,
  tagInput: string,
  run: Run = runBounded,
  {
    channel,
    sourceSha,
    certifiedZipSha256,
  }: {
    channel?: string | undefined;
    sourceSha?: string | undefined;
    certifiedZipSha256?: string | undefined;
  } = {},
) {
  const repo = repoSchema.parse(repoInput);
  const tag = tagSchema.parse(tagInput);
  const release = await findRelease(repo, tag, run);
  if (!release) throw new Error(`No release is tagged ${tag}`);
  const { manifest, bytes } = await verifyDraftAssets(repo, tag, run);
  if (manifest.launchCheck !== "passed") throw Error("Draft lacks passed launch-check evidence");
  releaseManifest(release, manifest);
  checkChannel(manifest, channel);
  publicGuard(repo, manifest);
  // The workflow runs this publisher from its own commit, not the release source,
  // so it names the source it resolved instead of trusting the draft's claim.
  if (sourceSha !== undefined && manifest.sourceSha !== sourceSha)
    throw new Error("Draft was built from another source");
  // The update journey certifies one exact zip. verifyDraftAssets has just checked
  // the freshly downloaded zip against the manifest, so comparing the manifest's
  // hash refuses a later swap even when release.json and SHA256SUMS were rewritten.
  if (
    certifiedZipSha256 !== undefined &&
    manifest.assets[channelConfig(manifest.channel).zip] !== hashSchema.parse(certifiedZipSha256)
  )
    throw new Error("Draft zip is not the certified build");
  // Installers and updaters follow Latest immediately, so nothing becomes public
  // until the draft's stored bytes match its manifest. A rerun after publication
  // only repeats the anonymous check below.
  if (release.draft) {
    if (manifest.channel === "stable") {
      await verifyInsiderProvenance(
        {
          repo,
          tag: `v${manifest.version}-insider`,
          sourceSha: manifest.sourceSha,
          version: manifest.version,
          platforms: platformsOf(manifest),
        },
        run,
      );
      await headGuard(repo, "stable", manifest.version, run);
    } else await headGuard(repo, "beta", manifest.version, run);
    await requireWindowsKept(repo, manifest, run);
    await run("node", [
      ".github/scripts/ci-released-api.mjs",
      "--candidate",
      `desktop-${manifest.channel}`,
      manifest.sourceSha,
    ]);
    await run("gh", [
      "api",
      "--method",
      "PATCH",
      `repos/${repo}/releases/${release.id}`,
      "-F",
      "draft=false",
      "-F",
      `prerelease=${manifest.prerelease}`,
      "-f",
      `make_latest=${!manifest.prerelease}`,
    ]);
  }
  const temp = await mkdtemp(path.join(tmpdir(), "opensteer-published-check-"));
  try {
    for (const name of [...Object.keys(manifest.assets), "release.json"]) {
      await run(
        "curl",
        [
          "-q",
          "-fsSL",
          "--proto",
          "=https",
          "--proto-redir",
          "=https",
          "--tlsv1.2",
          "--connect-timeout",
          "30",
          "--max-time",
          "600",
          "-o",
          path.join(temp, name),
          `https://github.com/${repo}/releases/download/${tag}/${name}`,
        ],
        { timeoutMs: 610_000 },
      );
    }
    await verifyAssets(temp, manifest);
    if (!(await readFile(path.join(temp, "release.json"))).equals(bytes))
      throw new Error("Published release.json differs");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const usage = `Usage: pnpm desktop:public-release <prepare|prepare-windows|merge|add-home|draft|publish> [options]

Subcommands:
  prepare   Build release directory (ZIP, blockmap, updater YAML, SHA256SUMS, manifest):
              --channel beta|stable --app-zip /abs/app.zip --version X.Y.Z
              --source-sha 40_HEX --out /abs/new-dir --launch-check-passed
              [--download-base URL] [--allow-private-feed] [--notes-file PATH]
            Set --launch-check-passed only after the launch checker passed on those exact ZIP bytes.
  prepare-windows
            On Windows, verify the signed installer and the app it installs, then write it,
            its blockmap, the channel's updater feed and windows.json to a new directory:
              --channel beta|stable --installer /abs/${WINDOWS_INSTALLER_NAME}
              --feed /abs/feed.yml --version X.Y.Z --source-sha 40_HEX --out /abs/new-dir
              --launch-check-passed [--publisher-name DN] [--allow-private-feed]
            The publisher defaults to OPENSTEER_WINDOWS_PUBLISHER_NAME.
  merge     Combine a prepared Mac directory and a prepared Windows directory into one
            new release directory naming both platforms:
              --mac-dir /abs/prepared-mac --windows-dir /abs/prepared-windows --out /abs/new-dir
  add-home  Add the images a Cloud Computer's Home runs, by name, and its installer:
              --dir /abs/prepared --home-dir /abs/home --out /abs/new-dir
  draft     Create/update GitHub release draft from prepared directory:
              --dir /abs/prepared --repo owner/repo [--channel beta|stable] [--preview RUN_ID-ATTEMPT]
  publish   Verify and publish an existing draft release (normally run by release.yml):
              --repo owner/repo --tag TAG [--channel beta|stable]
              [--source-sha 40_HEX] [--certified-zip-sha256 64_HEX]
  -h, --help  Show this help
`;

export async function main(args = process.argv.slice(2)) {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(usage);
    return;
  }
  const [subcommand, ...rest] = args;
  const { values } = parseArgs({
    args: rest,
    options: {
      "launch-check-passed": { type: "boolean" },
      channel: { type: "string" },
      "app-zip": { type: "string" },
      version: { type: "string" },
      "source-sha": { type: "string" },
      out: { type: "string" },
      "download-base": { type: "string" },
      "notes-file": { type: "string" },
      "allow-private-feed": { type: "boolean" },
      dir: { type: "string" },
      repo: { type: "string" },
      tag: { type: "string" },
      "certified-zip-sha256": { type: "string" },
      installer: { type: "string" },
      feed: { type: "string" },
      "publisher-name": { type: "string" },
      "mac-dir": { type: "string" },
      "windows-dir": { type: "string" },
      "home-dir": { type: "string" },
      preview: { type: "string" },
    },
  });
  const required = (key: keyof typeof values) => z.string().min(1).parse(values[key]);
  if (subcommand === "prepare")
    await prepare({
      channel: channelSchema.parse(required("channel")),
      launchCheckPassed: values["launch-check-passed"] ?? false,
      appZip: required("app-zip"),
      version: required("version"),
      sourceSha: required("source-sha"),
      out: required("out"),
      ...(values["download-base"] ? { downloadBase: values["download-base"] } : {}),
      allowPrivateFeed: values["allow-private-feed"] ?? false,
      ...(values["notes-file"] ? { notesFile: values["notes-file"] } : {}),
    });
  else if (subcommand === "prepare-windows")
    await prepareWindows({
      channel: channelSchema.parse(required("channel")),
      launchCheckPassed: values["launch-check-passed"] ?? false,
      installer: required("installer"),
      feed: required("feed"),
      version: required("version"),
      sourceSha: required("source-sha"),
      out: required("out"),
      ...(values["publisher-name"] ? { publisherName: values["publisher-name"] } : {}),
      allowPrivateFeed: values["allow-private-feed"] ?? false,
    });
  else if (subcommand === "merge")
    await mergePreparedReleases({
      macDir: required("mac-dir"),
      windowsDir: required("windows-dir"),
      out: required("out"),
    });
  else if (subcommand === "add-home")
    await addHome({ dir: required("dir"), homeDir: required("home-dir"), out: required("out") });
  else if (subcommand === "draft")
    await draft(
      required("dir"),
      required("repo"),
      runBounded,
      values.channel,
      values.preview !== undefined ? { preview: values.preview } : undefined,
    );
  else if (subcommand === "publish")
    await publish(required("repo"), required("tag"), runBounded, {
      channel: values.channel,
      sourceSha: values["source-sha"] || undefined,
      certifiedZipSha256: values["certified-zip-sha256"] || undefined,
    });
  else
    throw new Error(
      "Usage: desktop:public-release prepare|prepare-windows|merge|add-home|draft|publish [options]",
    );
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
