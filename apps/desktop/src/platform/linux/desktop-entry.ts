// Escaping adapted from T3 Code (MIT): apps/desktop/src/app/DesktopLinuxUrlHandler.ts.
// See THIRD_PARTY_NOTICES.md.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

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
 * and registers callback schemes against, when it does not already say exactly that. Returns
 * whether it wrote.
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
  mkdirSync(input.applicationsDirectory, { recursive: true });
  writeFileSync(file, entry, { encoding: "utf8", mode: 0o644 });
  return true;
}
