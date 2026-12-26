import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { setPrivateFileMode } from "@opensteer/shared/privateFiles";
import { homedir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import type { HarnessProcessLaunchWrapper, HarnessProviderState } from "@opensteer/harness";

const exec = promisify(execFile);

/**
 * The person's login, unable to renew itself. Renewing uses its token up, so copies that renew at
 * the same time sign the person out everywhere. Blank, not left out: Codex reads no login without it.
 */
const withoutRenewal = (login: string) =>
  JSON.stringify(
    JSON.parse(login, (key, value: unknown) =>
      key === "refreshToken" || key === "refresh_token" ? "" : value,
    ),
  );

/**
 * One sample's disposable engine environment: a private HOME and engine
 * profile holding only a copy of the existing login, so engines start without
 * the user's configuration, hooks, MCP servers or history. The engine runs
 * under its own modes, exactly as a Run does.
 */
export async function isolate(root: string, engine: "claude" | "codex", signal: AbortSignal) {
  signal.throwIfAborted();
  const rootPath = await realpath(root);
  const privateRoot = join(rootPath, "private");
  const providerHome = join(privateRoot, "provider");
  const workspace = join(rootPath, "Opensteer");
  const temporary = join(rootPath, "tmp");
  await Promise.all(
    [providerHome, workspace, temporary].map((path) =>
      mkdir(path, { recursive: true, mode: 0o700 }),
    ),
  );
  // Copy only authentication, never user MCP servers, plugins, instructions,
  // hooks, history or provider routing, into this sample's own directory.
  if (engine === "codex") {
    const source = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
    await writeFile(
      join(providerHome, "auth.json"),
      withoutRenewal(await readFile(source, "utf8")),
      { mode: 0o600 },
    );
    await setPrivateFileMode(join(providerHome, "auth.json"));
  } else {
    const originalHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    let credentials: string;
    try {
      credentials = await readFile(join(originalHome, ".credentials.json"), "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      // Claude Code's native macOS login lives in Keychain; never print it or
      // import a user API key. The private engine profile gets a disposable copy.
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
    const login = JSON.parse(credentials) as { claudeAiOauth?: { expiresAt?: number } };
    if ((login.claudeAiOauth?.expiresAt ?? Infinity) <= Date.now())
      throw new Error(
        "Your Claude login has run out, and an eval never renews it. Send Claude Code one message, then start again.",
      );
    await writeFile(join(providerHome, ".credentials.json"), withoutRenewal(credentials), {
      mode: 0o600,
    });
  }
  const providerState: HarnessProviderState = {
    continuationKey: `eval:${root}`,
    kind: "ambient",
    providerHomeDirectory: undefined,
    privateStateRoot: privateRoot,
    store: { directory: providerHome, id: `eval:${root}` },
  };
  // A Run's shell has no `opensteer` command, and this computer may have one of its own.
  const commands = join(rootPath, "bin");
  await mkdir(commands, { mode: 0o700 });
  await writeFile(
    join(commands, "opensteer"),
    '#!/bin/sh\necho "command not found: opensteer" >&2\nexit 127\n',
    { mode: 0o700 },
  );
  const sqliteHome = join(providerHome, "sqlite");
  await mkdir(sqliteHome, { recursive: true });
  const environment: Record<string, string> = {
    HOME: rootPath,
    PATH: [commands, process.env.PATH ?? "/usr/bin:/bin"].join(delimiter),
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
