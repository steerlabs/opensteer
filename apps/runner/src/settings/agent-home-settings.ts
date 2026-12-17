import { watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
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
async function settingsVersion(path: string): Promise<string> {
  try {
    const stat = await lstat(path, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unavailable";
  }
}

const activeWatcherFallbackMs = 30_000;
const recoveryFallbackMs = 2_000;

export function watchAgentHomeSettings(agentHomePath: string, changed: () => void): () => void {
  const path = join(agentHomePath, agentHomeSettingsFileName);
  let version = settingsVersion(path);
  let stopped = false;
  let checking = false;
  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  let fallback: NodeJS.Timeout | undefined;
  const check = async () => {
    if (checking || stopped) return;
    checking = true;
    const before = await version;
    version = settingsVersion(path);
    const after = await version;
    checking = false;
    if (!stopped && before !== after) changed();
  };
  const resetFallback = () => {
    if (fallback) {
      clearInterval(fallback);
      fallback = undefined;
    }
    if (stopped) return;
    const intervalMs = watcher ? activeWatcherFallbackMs : recoveryFallbackMs;
    fallback = setInterval(() => {
      if (!watcher) attachWatcher();
      void check();
    }, intervalMs);
    fallback.unref();
  };
  const attachWatcher = () => {
    if (stopped || watcher) return;
    try {
      const next = watch(agentHomePath, { persistent: false }, (_event, name) => {
        if (stopped || (name !== agentHomeSettingsFileName && name !== null)) return;
        clearTimeout(timer);
        timer = setTimeout(() => void check(), 200);
      });
      next.on("error", () => {
        next.close();
        if (watcher === next) {
          watcher = undefined;
          resetFallback();
        }
      });
      watcher = next;
    } catch {
      // The metadata check also covers a temporarily unavailable directory.
    }
    resetFallback();
  };
  attachWatcher();
  return () => {
    stopped = true;
    if (fallback) clearInterval(fallback);
    clearTimeout(timer);
    watcher?.close();
    watcher = undefined;
  };
}
