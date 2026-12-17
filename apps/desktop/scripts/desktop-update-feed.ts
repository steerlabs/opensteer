import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * The feed file electron-updater reads for a Windows or Linux release, written beside the
 * installers electron-builder made: `publish` is off, so electron-builder writes none itself.
 * The Mac's `latest-mac.yml` comes from `desktop-public-release.ts` instead.
 */
export function desktopUpdateFeedName(
  operatingSystem: "linux" | "win32",
  track: "beta" | "stable",
): string {
  const channel = track === "beta" ? "insider" : "latest";
  return operatingSystem === "linux" ? `${channel}-linux.yml` : `${channel}.yml`;
}

/**
 * The Windows installer every feed and download names. electron-updater installs each update in
 * place, so the name carries no version, as `electron-builder.yml`'s `win.artifactName` says.
 */
export const windowsUpdateInstaller = "Opensteer-win-x64-setup.exe";

/** The installers a feed lists: the NSIS setup, or both the AppImage and the `.deb`. */
export function desktopUpdateInstallers(
  operatingSystem: "linux" | "win32",
  names: readonly string[],
): readonly string[] {
  if (operatingSystem === "win32") {
    const installers = names.filter((name) => name.toLowerCase().endsWith(".exe"));
    if (installers.length !== 1 || installers[0] !== windowsUpdateInstaller)
      throw new Error(`A win32 release needs exactly one installer, ${windowsUpdateInstaller}.`);
    return installers;
  }
  const extensions = [".AppImage", ".deb"];
  const installers = extensions.map((extension) => {
    const matches = names.filter((name) => name.endsWith(extension));
    if (matches.length !== 1)
      throw new Error(`A ${operatingSystem} release needs exactly one ${extension} installer.`);
    return matches[0]!;
  });
  return installers;
}

export async function writeDesktopUpdateFeed(options: {
  readonly directory: string;
  readonly operatingSystem: "linux" | "win32";
  readonly track: "beta" | "stable";
  readonly version: string;
  readonly releaseDate?: Date;
}): Promise<string> {
  const entries = await readdir(options.directory, { withFileTypes: true });
  const installers = desktopUpdateInstallers(
    options.operatingSystem,
    entries.filter((entry) => entry.isFile()).map((entry) => entry.name),
  );
  const files = await Promise.all(
    installers.map(async (name) => {
      const file = path.join(options.directory, name);
      return { url: name, sha512: await sha512(file), size: (await stat(file)).size };
    }),
  );
  const feed = path.join(
    options.directory,
    desktopUpdateFeedName(options.operatingSystem, options.track),
  );
  await writeFile(feed, desktopUpdateFeedYaml(options.version, files, options.releaseDate));
  return feed;
}

/** JSON scalars are also YAML scalars, as in `desktopAppUpdateYaml`. */
export function desktopUpdateFeedYaml(
  version: string,
  files: readonly { readonly url: string; readonly sha512: string; readonly size: number }[],
  releaseDate = new Date(),
): string {
  const [primary] = files;
  if (!primary) throw new Error("An update feed lists at least one installer.");
  return [
    `version: ${JSON.stringify(version)}`,
    "files:",
    ...files.flatMap((file) => [
      `  - url: ${JSON.stringify(file.url)}`,
      `    sha512: ${JSON.stringify(file.sha512)}`,
      `    size: ${file.size}`,
    ]),
    `path: ${JSON.stringify(primary.url)}`,
    `sha512: ${JSON.stringify(primary.sha512)}`,
    `releaseDate: ${JSON.stringify(releaseDate.toISOString())}`,
    "",
  ].join("\n");
}

async function sha512(file: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("base64");
}
