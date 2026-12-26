import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import type { Socket } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { HarnessProcessLaunchWrapper, HarnessProviderState } from "@opensteer/harness";
import type { Engine } from "./engine.js";

const exec = promisify(execFile);

/**
 * A folder that is gone when this process is, however it ends: samples hold a login. A second
 * process waits for the end of its input, which even a killed owner closes. It is nobody's child, so
 * stopping the owner with everything it started leaves it to its work.
 */
export async function disposableFolder(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "opensteer-eval-")));
  const remove = `require("node:fs").rmSync(${JSON.stringify(path)}, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })`;
  const cleaner = `process.stdin.resume().on("end", () => ${remove})`;
  const starter = spawn(
    process.execPath,
    [
      "-e",
      `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(cleaner)}], { detached: true, stdio: [3, "ignore", "ignore"], env: {} }).unref()`,
    ],
    // Not its input, which Node closes with the starter; this one stays open as long as we live.
    { stdio: ["ignore", "ignore", "ignore", "pipe"], env: {} },
  );
  (starter.stdio[3] as Socket).unref();
  const [code] = (await once(starter, "exit")) as [number | null];
  if (code !== 0) throw new Error("The eval's cleaner did not start");
  return path;
}

/**
 * The one sign-in evals use for Gemini, made for them alone (`--sign-in`). Google's engine only takes
 * a login it can renew, and the one a person works with is never lent.
 */
export const antigravityProfile = join(
  homedir(),
  ".local/state/opensteer/evals/antigravity-profile",
);

export async function lendAntigravitySignIn(
  providerHome: string,
  profile = antigravityProfile,
): Promise<void> {
  const login = join("antigravity-acp", "antigravity-oauth-token");
  const text = await readFile(join(profile, login), "utf8").catch(() => {
    throw new Error(
      "Gemini needs a sign-in of its own for evals. Make it once: pnpm eval:agent-tools --engine antigravity --sign-in",
    );
  });
  await mkdir(join(providerHome, "antigravity-acp"), { recursive: true, mode: 0o700 });
  await writeFile(join(providerHome, login), text, { mode: 0o600 });
}

/** Claude Code renews its own sign-in once less than this is left of it. */
const claudeRenewalMs = 5 * 60_000;

/**
 * One sample's disposable engine environment: a private HOME and engine
 * profile that can use the person's login but not renew it, so engines start
 * without the user's configuration, hooks, MCP servers or history. The engine
 * runs under its own modes, exactly as a Run does, inside a sandbox that hides
 * the person's files, keychain, apps and local servers.
 */
export async function isolate(root: string, engine: Engine, signal: AbortSignal) {
  signal.throwIfAborted();
  // Before a login is read.
  if (process.platform !== "darwin" && process.env.OPENSTEER_EVAL_UNCONFINED !== "1")
    throw new Error(
      "Only macOS can hide your files and sign-ins from a sample. Where neither is on this computer, set OPENSTEER_EVAL_UNCONFINED=1.",
    );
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
  await lendSignIn[engine](providerHome, signal);
  const commands = join(privateRoot, "commands");
  await mkdir(commands);
  await symlink(realpathSync(process.execPath), join(commands, "node"));
  const providerState: HarnessProviderState = {
    continuationKey: `eval:${root}`,
    ...(engine === "antigravity"
      ? { kind: "isolated", providerHomeDirectory: providerHome }
      : { kind: "ambient", providerHomeDirectory: undefined }),
    privateStateRoot: privateRoot,
    store: { directory: providerHome, id: `eval:${root}` },
  };
  const sqliteHome = join(providerHome, "sqlite");
  await mkdir(sqliteHome, { recursive: true });
  const environment: Record<string, string> = {
    HOME: rootPath,
    // Node and the system's own commands. What else a person installed would change what an agent
    // reaches for, and with it the score.
    PATH: [commands, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    TMPDIR: temporary,
    // Where zsh writes a here-document; it does not follow TMPDIR.
    TMPPREFIX: join(temporary, "zsh"),
    LANG: "en_US.UTF-8",
    // macOS hands out certificates through the service that also guards the keychain.
    ...(process.platform === "darwin" ? { SSL_CERT_FILE: "/etc/ssl/cert.pem" } : {}),
    CLAUDE_CONFIG_DIR: providerHome,
    CLAUDE_CODE_TMPDIR: temporary,
    // Connectors come with the copied login, not with any file here.
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CODEX_HOME: providerHome,
    CODEX_SQLITE_HOME: sqliteHome,
  };
  return {
    workspace,
    privateRoot,
    providerHome,
    providerState,
    environment,
    wrapProcessLaunch: await sandbox(rootPath, join(privateRoot, "sandbox.sb"), signal),
  };
}

/**
 * Gives a sample the use of the person's login. Claude's and Codex's refresh
 * tokens work once: a second holder renewing makes the provider sign the
 * person out everywhere, so a sample only ever gets the short-lived access
 * token. Gemini's is a sign-in made for evals alone. Nothing else is copied: no MCP logins,
 * plugins, instructions, hooks, history or provider routing.
 */
export const lendSignIn: Record<
  Engine,
  (providerHome: string, signal: AbortSignal) => Promise<void>
> = {
  antigravity: (providerHome) => lendAntigravitySignIn(providerHome),
  claude: async (providerHome, signal) => {
    for (;;) {
      const login = await readClaudeLogin(signal);
      const left = (login.expiresAt ?? Infinity) - Date.now();
      if (left > claudeRenewalMs) {
        await writeFile(
          join(providerHome, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: login }),
          { mode: 0o600 },
        );
        return;
      }
      if (!(left > 0))
        throw new Error(
          "Your Claude Code sign-in has run out, and an eval never renews it. Send Claude Code one message, then start again.",
        );
      // Any Claude Code the person uses now renews it; a sample must not.
      await sleep(5_000, undefined, { signal });
    }
  },
  codex: async (providerHome) => {
    const source = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
    const login = CodexLoginSchema.safeParse(readLogin("Codex", await readFile(source, "utf8")));
    if (!login.success)
      throw new Error(
        "Codex is not signed in with a subscription, or its login is too old to say so. Sign in to Codex again.",
      );
    await writeFile(
      join(providerHome, "auth.json"),
      JSON.stringify({
        ...login.data,
        // It costs money.
        OPENAI_API_KEY: null,
        tokens: { ...login.data.tokens, refresh_token: "" },
      }),
      { mode: 0o600 },
    );
  },
};
/**
 * All a sample gets of a login: what the engine needs to use it, by name. Whatever else is in the
 * file, now or in a later version, stays behind.
 */
const ClaudeLoginSchema = z.object({
  accessToken: z.string(),
  expiresAt: z.number().nullish(),
  scopes: z.array(z.string()).optional(),
  subscriptionType: z.string().nullish(),
  rateLimitTier: z.string().nullish(),
});
const CodexLoginSchema = z.object({
  // Without it, Codex takes an API key and others beside the subscription first.
  auth_mode: z.literal("chatgpt"),
  last_refresh: z.string(),
  tokens: z.object({
    access_token: z.string(),
    account_id: z.string().nullish(),
    id_token: z.string(),
  }),
});

/** A parser's own error quotes what it read, and errors are kept with the results. */
function readLogin(engine: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`The ${engine} sign-in cannot be read`);
  }
}

async function readClaudeLogin(signal: AbortSignal) {
  const file = join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    ".credentials.json",
  );
  // Claude Code's native macOS login lives in Keychain.
  const text = existsSync(file)
    ? await readFile(file, "utf8")
    : (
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
          { maxBuffer: 1024 * 1024, timeout: 5000, signal },
        )
      ).stdout;
  const login = z
    .object({ claudeAiOauth: ClaudeLoginSchema })
    .safeParse(readLogin("Claude Code", text));
  if (!login.success) throw new Error("Claude Code is not signed in with a subscription");
  return login.data.claudeAiOauth;
}

/**
 * Wraps an engine in the macOS sandbox. Everything it starts inherits it. The
 * engine keeps the network and may start servers of its own; whatever listened
 * on this computer before the sample is the person's and is refused.
 */
async function sandbox(
  root: string,
  profile: string,
  signal: AbortSignal,
): Promise<HarnessProcessLaunchWrapper> {
  if (process.platform !== "darwin") return (launch) => launch;
  const temporary = await realpath(tmpdir());
  const hidden = ["/Users", "/Volumes", "/private/tmp", temporary];
  const listening = await exec("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fn"], {
    signal,
  }).then(
    ({ stdout }) => new Set([...stdout.matchAll(/^n.*:(\d+)$/gmu)].map((match) => match[1]!)),
  );
  const literal = (path: string) => JSON.stringify(path);
  const subpaths = (paths: readonly string[]) =>
    paths.map((path) => `(subpath ${literal(path)})`).join(" ");
  const node = dirname(dirname(realpathSync(process.execPath)));
  const rules = (engine: string) => `(version 1)
(allow default)
(deny file-read* file-write* ${subpaths(hidden)})
(deny file-write* (require-not (require-any ${subpaths([root, "/dev", join(dirname(temporary), "C")])})))
(allow file-read* file-write* ${subpaths([root])})
(allow file-read* ${subpaths([engine, node])})
(allow file-read-metadata ${[...new Set([root, engine, node].flatMap(ancestors))].map((path) => `(literal ${literal(path)})`).join(" ")})
(deny network-outbound ${hidden.map((path) => `(remote unix-socket (subpath ${literal(path)}))`).join(" ")})
${[...listening].map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`).join("\n")}
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.pasteboard.1"))
(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/usr/bin/security") (literal "/usr/sbin/screencapture"))
(deny appleevent-send)
(deny lsopen)
(deny signal)
(allow signal (target same-sandbox))
`;
  return (launch) => {
    // A link to it may lie in a hidden folder.
    const engine = realpathSync(launch.executable);
    writeFileSync(profile, rules(programFolder(engine)), { mode: 0o600 });
    return {
      ...launch,
      executable: "/usr/bin/sandbox-exec",
      args: ["-f", profile, engine, ...launch.args],
    };
  };
}

/** What an engine's program is made of: its app bundle, its package, or its folder. */
function programFolder(executable: string): string {
  for (let path = dirname(executable); path !== "/"; path = dirname(path))
    if (path.endsWith(".app") || basename(dirname(path)).startsWith("@")) return path;
  return dirname(executable);
}

function ancestors(path: string): string[] {
  return path === "/" ? [path] : [path, ...ancestors(dirname(path))];
}
