// Adapted from T3 Code (MIT): packages/shared/src/appImageRuntimeEnv.ts. See THIRD_PARTY_NOTICES.md.

type Environment = Readonly<Record<string, string | undefined>>;

/** What the AppImage runtime sets for the app itself, never for what the app starts. */
const appImageRuntimeKeys = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] as const;

/** Search paths the AppImage's AppRun points into its mount; ld.so also splits on semicolons. */
const appImagePathLikeSeparators = {
  PATH: /:/u,
  LD_LIBRARY_PATH: /[:;]/u,
  XDG_DATA_DIRS: /:/u,
  GSETTINGS_SCHEMA_DIR: /:/u,
} as const;

interface PosixPath {
  readonly absolute: boolean;
  readonly parts: readonly string[];
}

function posixPath(value: string): PosixPath {
  return {
    absolute: value.startsWith("/"),
    parts: value.split("/").filter((part) => part !== "" && part !== "."),
  };
}

function isUnderAppDir(entry: string, appDir: PosixPath): boolean {
  const normalized = posixPath(entry);
  // Where ".." lands depends on symlinks, so such an entry may point outside the mount: keep it.
  if (
    normalized.absolute !== appDir.absolute ||
    normalized.parts.length < appDir.parts.length ||
    normalized.parts.includes("..")
  ) {
    return false;
  }
  return appDir.parts.every((part, index) => normalized.parts[index] === part);
}

/**
 * `env` without the AppImage runtime: its own variables, and every search-path entry inside the
 * AppImage's mount, so a child resolves commands and libraries against the person's system and not
 * a mount that disappears when Opensteer quits. Outside an AppImage it returns `env` itself.
 *
 * Removed keys stay present as undefined: a spawn that extends `process.env`, which still holds
 * the AppImage's values, then drops them instead of copying them back in.
 */
export function stripAppImageRuntimeEnv(env: Environment): Environment {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return env;

  const stripped: Record<string, string | undefined> = { ...env };
  for (const key of appImageRuntimeKeys) stripped[key] = undefined;

  const appDir = env.APPDIR ? posixPath(env.APPDIR) : undefined;
  if (!appDir || appDir.parts.length === 0) return stripped;
  for (const [key, separator] of Object.entries(appImagePathLikeSeparators)) {
    const value = stripped[key];
    if (value === undefined) continue;
    const entries = value.split(separator);
    const kept = entries.filter((entry) => !isUnderAppDir(entry, appDir));
    if (kept.length === entries.length) continue;
    // An empty entry means the current directory; a lone one stays ":" since "" means none.
    stripped[key] =
      kept.length === 0 ? undefined : kept.length === 1 && kept[0] === "" ? ":" : kept.join(":");
  }
  return stripped;
}
