import { createHash } from "node:crypto";
import { statSync, watch, type FSWatcher } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import {
  ActiveUiThemeSchema,
  AgentHomeSettingsSchema,
  UiThemeFileSchema,
  UiThemeIdSchema,
  activeUiThemeIdFrom,
  agentHomeSettingsFileName,
  normalizeHexColor,
  themeCssLoadsRemoteFiles,
  uiThemeMaxFileBytes,
  uiThemeMaxFiles,
  uiThemeMaxTotalBytes,
  uiThemesDirectoryName,
  type ActiveUiTheme,
  type UiThemeError,
  type UiThemeId,
  type UiThemeState,
  type UiThemeSummary,
} from "@opensteer/core";
import type { AgentHomeSettingsError, RunnerSettingsReport } from "@opensteer/protocol";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { readBoundedRegularFile } from "@opensteer/shared/privateFiles";

export type AgentHomeSettingsRead = RunnerSettingsReport["result"];

export interface AgentHomeSettingsSnapshot {
  readonly result: AgentHomeSettingsRead;
  readonly themeState: UiThemeState;
}

const maximumSettingsBytes = 64 * 1024;
const themeFileSuffix = ".json";

/** Reads `<Agent home>/settings.json`. Agents write it, so every failure is reported, never thrown. */
export async function readAgentHomeSettings(agentHomePath: string): Promise<AgentHomeSettingsRead> {
  const path = join(agentHomePath, agentHomeSettingsFileName);
  const invalid = (error: Omit<AgentHomeSettingsError, "path">): AgentHomeSettingsRead => ({
    status: "invalid",
    error: { path, ...error, message: error.message.slice(0, 500) },
  });
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedRegularFile(path, maximumSettingsBytes, {
      changedError: () => new Error("It changed while it was being read"),
      invalidFileError: () => new Error("It must be a regular file, not a link or a folder"),
      missing: "null",
      sizeError: () => new Error(`It is larger than ${maximumSettingsBytes / 1024} KB`),
    });
  } catch (error) {
    return invalid({ message: error instanceof Error ? error.message : "It could not be read" });
  }
  if (!bytes) return { status: "missing" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return invalid({ message: "It is not valid UTF-8" });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const lines = text.slice(0, jsonErrorOffset(text)).split("\n");
    return invalid({
      line: lines.length,
      column: lines.at(-1)!.length + 1,
      message: (error instanceof Error ? error.message : "Invalid JSON")
        .replace(/ in JSON at position \d+.*$/su, "")
        .replace(/, \S*".*" is not valid JSON$/su, ""),
    });
  }
  const parsed = AgentHomeSettingsSchema.safeParse(value);
  if (parsed.success) return { status: "valid", settings: parsed.data };
  const issue = parsed.error.issues[0]!;
  return invalid({
    ...(issue.path.length ? { at: issue.path.join(".") } : {}),
    message: issue.message,
  });
}

type ThemeReadOutcome =
  | { readonly ok: true; readonly theme: ActiveUiTheme }
  | { readonly ok: false; readonly error: UiThemeError };

async function readThemeFile(themesDir: string, themeId: UiThemeId): Promise<ThemeReadOutcome> {
  const path = join(themesDir, `${themeId}${themeFileSuffix}`);
  const fail = (error: Omit<UiThemeError, "path" | "themeId">): ThemeReadOutcome => ({
    ok: false,
    error: { path, themeId, ...error, message: error.message.slice(0, 500) },
  });
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedRegularFile(path, uiThemeMaxFileBytes, {
      changedError: () => new Error("It changed while it was being read"),
      invalidFileError: () => new Error("Theme file must be a regular file, not a link or folder"),
      missing: "null",
      sizeError: () => new Error(`Theme file is larger than ${uiThemeMaxFileBytes / 1024} KB`),
    });
  } catch (error) {
    return fail({
      message: error instanceof Error ? error.message : "Theme file could not be read",
    });
  }
  if (!bytes) return fail({ message: `Theme "${themeId}" was not found` });
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail({ message: "Theme file is not valid UTF-8" });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const lines = text.slice(0, jsonErrorOffset(text)).split("\n");
    return fail({
      line: lines.length,
      column: lines.at(-1)!.length + 1,
      message: (error instanceof Error ? error.message : "Invalid JSON")
        .replace(/ in JSON at position \d+.*$/su, "")
        .replace(/, \S*".*" is not valid JSON$/su, ""),
    });
  }
  const parsed = UiThemeFileSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return fail({
      ...(issue.path.length ? { at: issue.path.join(".") } : {}),
      message: issue.message,
    });
  }
  if (parsed.data.css && themeCssLoadsRemoteFiles(parsed.data.css)) {
    return fail({
      at: "css",
      message:
        "Theme CSS cannot load remote resources: remove @import, image(), image-set(), src(), CSS escapes, or url() other than data: and #id",
    });
  }
  const revision = createHash("sha256").update(bytes).digest("hex");
  const active = ActiveUiThemeSchema.parse({
    id: themeId,
    name: parsed.data.name,
    appearance: parsed.data.appearance ?? "dark",
    ...(parsed.data.canvas ? { canvas: normalizeHexColor(parsed.data.canvas) } : {}),
    ...(parsed.data.accent ? { accent: normalizeHexColor(parsed.data.accent) } : {}),
    ...(parsed.data.tokens ? { tokens: parsed.data.tokens } : {}),
    ...(parsed.data.css ? { css: parsed.data.css } : {}),
    revision,
  });
  return { ok: true, theme: active };
}

async function resolveThemesDirectory(agentHomePath: string): Promise<string | null> {
  const canonicalHome = await realpath(agentHomePath).catch(() => null);
  if (!canonicalHome) return null;
  const candidate = join(canonicalHome, uiThemesDirectoryName);
  const canonicalThemes = await realpath(candidate).catch(() => null);
  if (!canonicalThemes) return null;
  const rel = relative(canonicalHome, canonicalThemes);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const info = await stat(canonicalThemes).catch(() => null);
  if (!info?.isDirectory()) return null;
  return canonicalThemes;
}

async function listAvailableThemes(agentHomePath: string): Promise<UiThemeSummary[]> {
  const themesDir = await resolveThemesDirectory(agentHomePath);
  if (!themesDir) return [];
  const entries = await readdir(themesDir).catch(() => [] as string[]);
  const available: UiThemeSummary[] = [];
  let examined = 0;
  let totalBytes = 0;
  for (const entry of [...entries].sort()) {
    if (!entry.endsWith(themeFileSuffix)) continue;
    const rawId = entry.slice(0, -themeFileSuffix.length);
    const idParsed = UiThemeIdSchema.safeParse(rawId);
    if (!idParsed.success) continue;
    examined += 1;
    if (examined > uiThemeMaxFiles) break;
    const outcome = await readThemeFile(themesDir, idParsed.data);
    if (!outcome.ok) continue;
    totalBytes += Buffer.byteLength(JSON.stringify(outcome.theme));
    if (totalBytes > uiThemeMaxTotalBytes) break;
    available.push({
      id: outcome.theme.id,
      name: outcome.theme.name,
      appearance: outcome.theme.appearance,
      hasCss: Boolean(outcome.theme.css?.trim()),
    });
  }
  return available;
}

/** Reads `<Agent home>/settings.json` together with `<Agent home>/themes/`. */
export async function readAgentHomeSettingsSnapshot(
  agentHomePath: string,
): Promise<AgentHomeSettingsSnapshot> {
  const [result, available] = await Promise.all([
    readAgentHomeSettings(agentHomePath),
    listAvailableThemes(agentHomePath),
  ]);
  if (result.status !== "valid") {
    return { result, themeState: { active: null, available } };
  }
  const activeId = activeUiThemeIdFrom(result.settings);
  if (!activeId) {
    return { result, themeState: { active: null, available } };
  }
  const themesDir =
    (await resolveThemesDirectory(agentHomePath)) ?? join(agentHomePath, uiThemesDirectoryName);
  const outcome = await readThemeFile(themesDir, activeId);
  if (!outcome.ok) {
    return {
      result,
      themeState: { active: null, available, error: outcome.error },
    };
  }
  return {
    result,
    themeState: { active: outcome.theme, available },
  };
}

/**
 * Atomically updates only the `"theme"` key in `<Agent home>/settings.json`,
 * preserving all other settings (`backgroundModels`, `taskTitleInstructions`).
 */
export async function setAgentHomeTheme(
  agentHomePath: string,
  theme: UiThemeId | null,
): Promise<void> {
  const canonicalHome = await realpath(agentHomePath);
  if (!(await stat(canonicalHome)).isDirectory()) {
    throw new Error("Agent home is not a folder");
  }
  if (theme !== null) {
    const themesDir = await resolveThemesDirectory(canonicalHome);
    if (!themesDir) {
      throw new Error(
        `Theme "${theme}" was not found in ${join(canonicalHome, uiThemesDirectoryName)}`,
      );
    }
    const outcome = await readThemeFile(themesDir, theme);
    if (!outcome.ok) {
      throw new Error(outcome.error.message);
    }
  }
  const settingsPath = join(canonicalHome, agentHomeSettingsFileName);
  const existingBytes = await readBoundedRegularFile(settingsPath, maximumSettingsBytes, {
    changedError: () => new Error("settings.json changed while it was being read"),
    invalidFileError: () => new Error("settings.json must be a regular file"),
    missing: "null",
    sizeError: () => new Error(`settings.json is larger than ${maximumSettingsBytes / 1024} KB`),
  });
  let current: Record<string, unknown> = {};
  if (existingBytes) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(existingBytes));
    } catch {
      throw new Error("settings.json contains invalid JSON; fix it before switching themes");
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new Error("settings.json must contain a JSON object");
    }
    current = { ...(parsedJson as Record<string, unknown>) };
  }
  if (theme === null) {
    delete current.theme;
  } else {
    current.theme = theme;
  }
  const validated = AgentHomeSettingsSchema.safeParse(current);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    throw new Error(issue?.message ?? "settings.json could not be validated");
  }
  await replacePrivateFileAtomically(settingsPath, `${JSON.stringify(validated.data, null, 2)}\n`);
}

/** Where JSON text that `JSON.parse` refused first goes wrong; V8 reports a position only sometimes. */
function jsonErrorOffset(text: string): number {
  let at = 0;
  const fail = (): never => {
    throw at;
  };
  const space = () => {
    while (/[ \t\n\r]/u.test(text[at] ?? "")) at++;
  };
  const expect = (token: string) => (text.startsWith(token, at) ? (at += token.length) : fail());
  const string = () => {
    expect('"');
    while (text[at] !== '"') {
      if (at >= text.length || text.charCodeAt(at) < 0x20) fail();
      at += text[at] === "\\" ? 2 : 1;
    }
    at++;
  };
  const list = (close: string, item: () => void) => {
    at++;
    space();
    if (text[at] === close) return void at++;
    for (;;) {
      item();
      space();
      if (text[at] === close) return void at++;
      expect(",");
    }
  };
  const value = (): void => {
    space();
    const next = text[at];
    if (next === "{")
      return list("}", () => {
        space();
        string();
        space();
        expect(":");
        value();
      });
    if (next === "[") return list("]", value);
    if (next === '"') return string();
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(
      text.slice(at),
    );
    if (!literal) fail();
    at += literal![0].length;
  };
  try {
    value();
    space();
  } catch (offset) {
    return offset as number;
  }
  return at;
}

/** Calls `changed` shortly after `settings.json` or any `<Agent home>/themes/*.json` changes. */
export function watchAgentHomeSettings(agentHomePath: string, changed: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  let themesWatcher: FSWatcher | undefined;
  let watchedThemesInode: string | undefined;
  let stopped = false;

  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(changed, 200);
  };

  const closeThemesWatcher = () => {
    themesWatcher?.close();
    themesWatcher = undefined;
    watchedThemesInode = undefined;
  };

  const syncThemesWatcher = () => {
    if (stopped) return;
    const themesDir = join(agentHomePath, uiThemesDirectoryName);
    let inode: string | undefined;
    try {
      const info = statSync(themesDir);
      if (info.isDirectory()) inode = `${info.dev}:${info.ino}`;
    } catch {
      inode = undefined;
    }
    if (!inode) {
      closeThemesWatcher();
      return;
    }
    if (themesWatcher && watchedThemesInode === inode) return;
    closeThemesWatcher();
    try {
      // Trigger on any change in `themes/` (debounced 200ms) so macOS FSEvents coalescing
      // a `*.json.tmp` write + atomic rename into a single event never drops a theme update.
      themesWatcher = watch(themesDir, { persistent: false }, () => {
        schedule();
      });
      watchedThemesInode = inode;
      themesWatcher.on("error", closeThemesWatcher);
    } catch {
      closeThemesWatcher();
    }
  };

  // Agent home itself: editors and agents replace settings.json or create/remove themes/.
  const homeWatcher = watch(agentHomePath, { persistent: false }, (_event, name) => {
    if (name === uiThemesDirectoryName || name === null) {
      syncThemesWatcher();
      schedule();
      return;
    }
    if (name !== agentHomeSettingsFileName) return;
    schedule();
  });
  syncThemesWatcher();

  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    closeThemesWatcher();
    homeWatcher.close();
  };
  homeWatcher.on("error", stop);
  return stop;
}
