import { lstatSync, statSync, watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { AgentHomeSettingsSchema, agentHomeSettingsFileName } from "@opensteer/core";
import type { AgentHomeSettingsError, RunnerSettingsReport } from "@opensteer/protocol";
import { readBoundedRegularFile } from "@opensteer/shared/privateFiles";

export type AgentHomeSettingsRead = RunnerSettingsReport["result"];

const maximumSettingsBytes = 64 * 1024;

/** Reads `<Agent home>/settings.json`. Agents write it, so every failure is reported, never thrown. */
export async function readAgentHomeSettings(agentHomePath: string): Promise<AgentHomeSettingsRead> {
  const path = join(agentHomePath, agentHomeSettingsFileName);
  const invalid = (error: Omit<AgentHomeSettingsError, "path">): AgentHomeSettingsRead => ({
    status: "invalid",
    error: { path, ...error, message: error.message.slice(0, 500).toWellFormed() },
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
  const parsed = AgentHomeSettingsSchema.strip().safeParse(value);
  if (parsed.success) return { status: "valid", settings: parsed.data };
  const issue = parsed.error.issues[0]!;
  return invalid({
    ...(issue.path.length ? { at: issue.path.join(".") } : {}),
    message: issue.message,
  });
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

// Directory notifications can be coalesced or lost during a VM resume or
// a busy filesystem's initial watch. Inspect only this entry's metadata.
// Unlike watchFile, lstat never follows a settings symlink.
async function settingsVersion(path: string, look: "first" | "later"): Promise<string> {
  try {
    // The Runner can read the settings as soon as the watcher returns.
    const stat =
      look === "first" ? lstatSync(path, { bigint: true }) : await lstat(path, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unavailable";
  }
}

function dirIdentity(dirPath: string): string | null {
  try {
    const stat = statSync(dirPath, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}/${stat.ino}` : null;
  } catch {
    return null;
  }
}

const activeWatcherFallbackMs = 30_000;
const recoveryFallbackMs = 2_000;

export function watchAgentHomeSettings(agentHomePath: string, changed: () => void): () => void {
  const path = join(agentHomePath, agentHomeSettingsFileName);
  const homeBase = basename(agentHomePath);
  let version = settingsVersion(path, "first");
  let stopped = false;
  let checking = false;
  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  let watchedHomeKey: string | undefined;
  let fallback: NodeJS.Timeout | undefined;
  let fallbackMs: number | undefined;
  const scheduleCheck = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void check(), 200);
  };
  const dropWatcherIfReplaced = (): boolean => {
    if (!watcher || dirIdentity(agentHomePath) === watchedHomeKey) return false;
    watcher.close();
    watcher = undefined;
    watchedHomeKey = undefined;
    resetFallback();
    return true;
  };
  const check = async () => {
    if (stopped) return;
    if (dropWatcherIfReplaced() || !watcher) attachWatcher();
    if (checking) return;
    checking = true;
    const before = await version;
    version = settingsVersion(path, "later");
    const after = await version;
    checking = false;
    if (!stopped && before !== after) changed();
  };
  const resetFallback = () => {
    if (stopped) {
      if (fallback) {
        clearInterval(fallback);
        fallback = undefined;
        fallbackMs = undefined;
      }
      return;
    }
    const intervalMs = watcher ? activeWatcherFallbackMs : recoveryFallbackMs;
    if (fallback && fallbackMs === intervalMs) return;
    if (fallback) clearInterval(fallback);
    fallbackMs = intervalMs;
    fallback = setInterval(() => {
      void check();
    }, intervalMs);
    fallback.unref();
  };
  const attachWatcher = () => {
    if (stopped || watcher) return;
    const identity = dirIdentity(agentHomePath);
    if (identity !== null) {
      try {
        const next = watch(agentHomePath, { persistent: false }, (event, name) => {
          if (stopped) return;
          if (name === agentHomeSettingsFileName || name === null) {
            dropWatcherIfReplaced();
            scheduleCheck();
            return;
          }
          if ((event === "rename" || name === homeBase) && dropWatcherIfReplaced()) {
            scheduleCheck();
          }
        });
        if (dirIdentity(agentHomePath) !== identity) {
          next.close();
        } else {
          next.on("error", () => {
            next.close();
            if (watcher === next) {
              watcher = undefined;
              watchedHomeKey = undefined;
              resetFallback();
            }
          });
          watcher = next;
          watchedHomeKey = identity;
        }
      } catch {
        // The metadata check also covers a temporarily unavailable directory.
      }
    }
    resetFallback();
  };
  attachWatcher();
  return () => {
    stopped = true;
    if (fallback) clearInterval(fallback);
    fallback = undefined;
    fallbackMs = undefined;
    clearTimeout(timer);
    watcher?.close();
    watcher = undefined;
    watchedHomeKey = undefined;
  };
}
