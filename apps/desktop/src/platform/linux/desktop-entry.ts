// Escaping adapted from T3 Code (MIT): apps/desktop/src/app/DesktopLinuxUrlHandler.ts.
// See THIRD_PARTY_NOTICES.md.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** A desktop entry string value, escaped as the Desktop Entry Specification's general rules read it. */
function desktopEntryString(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

/**
 * One quoted `Exec` argument. A launcher unescapes the value's string first, then unquotes the
 * argument and expands field codes, so this escapes in the reverse order.
 */
export function desktopEntryExecArgument(value: string): string {
  const quoted = value
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
    .replaceAll("$", "\\$")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%");
  return desktopEntryString(`"${quoted}"`);
}

/** `$XDG_DATA_HOME/applications`, where a person's own desktop entries live. */
export function linuxApplicationsDirectory(
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
): string {
  const dataHome = env.XDG_DATA_HOME?.trim();
  return path.posix.join(
    dataHome && path.posix.isAbsolute(dataHome)
      ? dataHome
      : path.posix.join(homeDirectory, ".local", "share"),
    "applications",
  );
}

/** Ownership marker written into AppImage-generated desktop entries so unrelated user entries are never overwritten. */
export const appImageDesktopEntryMarker = "# Managed by Opensteer AppImage";

/**
 * The entry that opens Opensteer's own links (its sign-in callbacks) in this AppImage. A deb
 * installs its entry system-wide; an AppImage has none, so `xdg-open` would have nothing to hand
 * the callback to. Hidden from menus: whatever integrates the AppImage owns its launcher.
 */
export function renderAppImageDesktopEntry(input: {
  readonly name: string;
  readonly appImage: string;
  readonly schemes: readonly string[];
}): string {
  return [
    appImageDesktopEntryMarker,
    "[Desktop Entry]",
    "Type=Application",
    `Name=${desktopEntryString(input.name)}`,
    `Exec=${desktopEntryExecArgument(input.appImage)} %U`,
    "Terminal=false",
    "NoDisplay=true",
    `MimeType=${input.schemes.map((scheme) => `x-scheme-handler/${scheme};`).join("")}`,
    "",
  ].join("\n");
}

/**
 * Writes the AppImage's entry as `<applications>/<entryName>.desktop`, the name Electron reports
 * and registers callback schemes against, when it does not already say exactly that. Preserves
 * any existing file not managed by Opensteer AppImage. Returns whether it wrote.
 */
export function writeAppImageDesktopEntry(input: {
  readonly applicationsDirectory: string;
  readonly entryName: string;
  readonly name: string;
  readonly appImage: string;
  readonly schemes: readonly string[];
}): boolean {
  const file = path.posix.join(input.applicationsDirectory, `${input.entryName}.desktop`);
  const entry = renderAppImageDesktopEntry(input);
  let current: string | null = null;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    current = null;
  }
  if (current === entry) return false;
  if (current !== null && !current.includes(appImageDesktopEntryMarker)) return false;
  mkdirSync(input.applicationsDirectory, { recursive: true });
  writeFileSync(file, entry, { encoding: "utf8", mode: 0o644 });
  return true;
}

export interface LinuxUrlSchemeRegistrationInput {
  readonly entryName: string;
  readonly scheme: string;
  readonly applicationsDirectory?: string;
  readonly run?: (command: string, args: readonly string[]) => Promise<void>;
  readonly log?: (
    event: string,
    fields: Readonly<Record<string, string | number | boolean>>,
  ) => void;
}

const linuxHelperTimeoutMs = 5_000;

async function runLinuxDesktopHelper(command: string, args: readonly string[]): Promise<void> {
  await execFileAsync(command, [...args], {
    timeout: linuxHelperTimeoutMs,
    windowsHide: true,
  });
}

/**
 * Registers `x-scheme-handler/<scheme>` with FreeDesktop (`update-desktop-database` and
 * `xdg-mime default`), matching T3 Code's `DesktopLinuxUrlHandler`. Never throws: Linux
 * desktops without `xdg-utils` or a desktop environment (headless/CI, minimal WMs) must
 * still start Opensteer even when system MIME registration is unavailable.
 */
export async function registerLinuxUrlSchemeHandler(
  input: LinuxUrlSchemeRegistrationInput,
): Promise<boolean> {
  const run = input.run ?? runLinuxDesktopHelper;
  const desktopFile = input.entryName.endsWith(".desktop")
    ? input.entryName
    : `${input.entryName}.desktop`;
  if (input.applicationsDirectory) {
    try {
      await run("update-desktop-database", [input.applicationsDirectory]);
    } catch (error) {
      input.log?.("desktop.linux.mime-cache-refresh-failed", {
        applicationsDirectory: input.applicationsDirectory,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  try {
    await run("xdg-mime", ["default", desktopFile, `x-scheme-handler/${input.scheme}`]);
    return true;
  } catch (error) {
    input.log?.("desktop.linux.protocol-registration-failed", {
      desktopFile,
      scheme: input.scheme,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
