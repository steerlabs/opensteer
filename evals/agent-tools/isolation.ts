import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { setPrivateFileMode } from "@opensteer/shared/privateFiles";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { HarnessProcessLaunchWrapper, HarnessProviderState } from "@opensteer/harness";

const exec = promisify(execFile);

/** Minimum remaining lifetime on a copied access token so workers never race on refresh. */
const minimumAccessTokenLifetimeMs = 2 * 60_000;

function stripRefreshTokens(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "refreshToken" || key === "refresh_token") continue;
    result[key] = stripRefreshTokens(entry);
  }
  return result;
}

function prepareCopiedCredentials(engine: "claude" | "codex", raw: string): string {
  const parsed: unknown = JSON.parse(raw);
  if (engine === "claude" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const oauth = (parsed as Record<string, unknown>).claudeAiOauth;
    if (oauth && typeof oauth === "object" && !Array.isArray(oauth)) {
      const expiresAt = (oauth as Record<string, unknown>).expiresAt;
      if (typeof expiresAt === "number" && expiresAt <= Date.now() + minimumAccessTokenLifetimeMs) {
        throw new Error(
          "Claude login is expired or about to expire; refresh it in Claude Code before running evals (eval isolation never copies rotating refresh tokens).",
        );
      }
    }
  }
  // Never copy single-use rotating refresh tokens into disposable eval homes:
  // parallel workers refreshing the same token family revoke the owner's login everywhere.
  return JSON.stringify(stripRefreshTokens(parsed));
}

/**
 * One sample's disposable engine environment: a private HOME and engine
 * profile holding only a non-refreshable copy of the existing login, so engines
 * start without the user's configuration, hooks, MCP servers or history and
 * cannot rotate or revoke the user's live OAuth refresh token family.
 */
export async function isolate(root: string, engine: "claude" | "codex", signal: AbortSignal) {
  signal.throwIfAborted();
  const rootPath = await realpath(root);
  const privateRoot = join(rootPath, "private");
  const providerHome = join(privateRoot, "provider");
  const workspace = join(rootPath, "workspace");
  const temporary = join(rootPath, "tmp");
  await Promise.all(
    [providerHome, workspace, temporary].map((path) =>
      mkdir(path, { recursive: true, mode: 0o700 }),
    ),
  );
  // Copy only non-refreshable access credentials, never user MCP servers,
  // plugins, instructions, hooks, history, routing, or rotating refresh tokens.
  if (engine === "codex") {
    const source = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
    const raw = await readFile(source, "utf8");
    const target = join(providerHome, "auth.json");
    await writeFile(target, prepareCopiedCredentials("codex", raw), { mode: 0o600 });
    await setPrivateFileMode(target);
  } else {
    const originalHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    let credentials: string;
    try {
      credentials = await readFile(join(originalHome, ".credentials.json"), "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      // Claude Code's native macOS login lives in Keychain; never print it or
      // import a user API key. The private engine profile gets a disposable copy
      // with rotating refresh tokens stripped.
      credentials = (
        await exec(
          "/usr/bin/security",
          [
            "find-generic-password",
            "-s",
            "Claude Code-credentials",
            "-a",
            userInfo().username,
            "-w",
          ],
          { maxBuffer: 64 * 1024, timeout: 5000, signal },
        )
      ).stdout.trim();
    }
    const target = join(providerHome, ".credentials.json");
    await writeFile(target, prepareCopiedCredentials("claude", credentials), { mode: 0o600 });
    await setPrivateFileMode(target);
  }
  const providerState: HarnessProviderState = {
    continuationKey: `eval:${root}`,
    kind: "ambient",
    providerHomeDirectory: undefined,
    privateStateRoot: privateRoot,
    store: { directory: providerHome, id: `eval:${root}` },
  };
  const sqliteHome = join(providerHome, "sqlite");
  await mkdir(sqliteHome, { recursive: true });
  const environment: Record<string, string> = {
    HOME: rootPath,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: temporary,
    LANG: "en_US.UTF-8",
    CLAUDE_CONFIG_DIR: providerHome,
    // Connectors come with the copied login, not with any file here.
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CODEX_HOME: providerHome,
    CODEX_SQLITE_HOME: sqliteHome,
  };
  const wrapProcessLaunch: HarnessProcessLaunchWrapper = (launch) => launch;
  return {
    workspace,
    privateRoot,
    providerHome,
    providerState,
    environment,
    wrapProcessLaunch,
    close: async () => {},
  };
}
