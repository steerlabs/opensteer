import { OpensteerError } from "@opensteer/core";
import {
  meetsMinimumVersion,
  startMcpServerSignIn,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationStart,
  type HarnessMcpServer,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";

/** The part of a Codex app-server client the person's MCP servers need. */
export interface CodexMcpClient {
  request(
    method: string,
    params: { readonly [key: string]: string | boolean | null },
    timeoutMs?: number,
  ): Promise<unknown>;
}

/** Codex answers once every server has started or failed, so a silent one holds back all others. */
const listTimeoutMs = 35_000;
/** After this long each server is asked by itself as well, which starts it a second time. */
const wholeListAloneMs = 3_000;
const oneServerSeconds = 10;
/** An older Codex ignores the name, and would make every server look silent. */
const asksByNameFrom = "0.159.0";
/** Pages are only a safety bound: Codex answers with every server at once unless asked otherwise. */
const maxPages = 16;

/**
 * Codex splits the settings of one conversation at every dot, quoted or not, and refuses to start
 * the conversation over the half-named server that leaves. `codex mcp add` allows no such name.
 */
export const codexCanLeaveOutMcpServer = (name: string) => /^[A-Za-z0-9_-]+$/u.test(name);

function reported(server: unknown, off: ReadonlySet<string>): HarnessMcpServer | undefined {
  if (!isRecord(server) || typeof server.name !== "string") return undefined;
  const plugin = typeof server.pluginId === "string";
  // Nor does it find a plugin's server among those one conversation can change.
  const fixed = plugin || !codexCanLeaveOutMcpServer(server.name);
  const names = {
    name: server.name,
    title: server.name,
    ...(fixed ? { fixed } : {}),
    ...(plugin ? { origin: "Codex plugin" } : {}),
  };
  if (!fixed && off.has(server.name)) return { ...names, status: "off" };
  // A server can work with no sign-in though Codex says there is none, so what runs comes first.
  const tools = isRecord(server.tools) ? Object.keys(server.tools).length : 0;
  if (isRecord(server.serverInfo) || tools > 0) return { ...names, status: "on" };
  // Neither running nor failed: the person's own configuration turns it off.
  if (typeof server.toolsError !== "string") return undefined;
  if (server.authStatus === "notLoggedIn") return { ...names, status: "sign-in" };
  return {
    ...names,
    detail: server.toolsError.replace(/^MCP startup failed:\s*/u, "") || "It didn't start",
    status: "failed",
  };
}

interface CodexMcpListInput {
  readonly off: readonly string[];
  readonly ownNames: ReadonlySet<string>;
  readonly version?: string | undefined;
  /** Given the whole list when the answer is only what each server said by itself. */
  readonly late?: ((whole: Promise<readonly HarnessMcpServer[]>) => void) | undefined;
}

export async function listCodexMcpServers(
  client: CodexMcpClient,
  input: CodexMcpListInput,
): Promise<readonly HarnessMcpServer[]> {
  let complete = false;
  const whole = listAtOnce(client, input).finally(() => (complete = true));
  if (!input.version || !meetsMinimumVersion(input.version, asksByNameFrom)) return whole;
  const after = (ms: number) =>
    new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), ms).unref();
    });
  const soon = await Promise.race([whole, after(wholeListAloneMs)]);
  if (soon) return soon;
  // The settings do not name a plugin's servers, so the whole list has all this time to come first.
  const named = Promise.all([listByName(client, input), after(oneServerSeconds * 1_000)]);
  return Promise.race([
    whole,
    named.then(
      ([servers]) => {
        if (!complete) input.late?.(whole);
        return servers;
      },
      () => whole,
    ),
  ]);
}

/** What the person's settings name, each asked by itself. */
async function listByName(
  client: CodexMcpClient,
  input: CodexMcpListInput,
): Promise<readonly HarnessMcpServer[]> {
  const off = new Set(input.off);
  const answer = await client.request("config/read", { includeLayers: false }, listTimeoutMs);
  const config = isRecord(answer) && isRecord(answer.config) ? answer.config : {};
  const names = Object.entries(isRecord(config.mcp_servers) ? config.mcp_servers : {})
    .filter(([name, set]) => !input.ownNames.has(name) && !(isRecord(set) && set.enabled === false))
    .map(([name]) => name);
  const servers = await Promise.all(
    names.map(async (name) => {
      const silent = { name, toolsError: `It didn't answer within ${oneServerSeconds} seconds` };
      if (off.has(name) && codexCanLeaveOutMcpServer(name)) return reported(silent, off);
      const status = await client
        .request(
          "mcpServerStatus/list",
          { cursor: null, detail: "toolsAndAuthOnly", serverName: name },
          oneServerSeconds * 1_000,
        )
        .catch((error: unknown) => {
          if (!(error instanceof OpensteerError) || error.code !== "timeout") throw error;
          return { data: [silent] };
        });
      const data = isRecord(status) && Array.isArray(status.data) ? status.data : [];
      const own: unknown = data.find((entry) => isRecord(entry) && entry.name === name);
      return reported(own, off);
    }),
  );
  const shown = servers.filter((server) => server !== undefined);
  if (shown.length === 0) throw new Error("Codex reported none of the servers it was asked for");
  return shown;
}

async function listAtOnce(
  client: CodexMcpClient,
  input: CodexMcpListInput,
): Promise<readonly HarnessMcpServer[]> {
  const off = new Set(input.off);
  const servers: HarnessMcpServer[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const answer: unknown = await client.request(
      "mcpServerStatus/list",
      { cursor, detail: "toolsAndAuthOnly" },
      listTimeoutMs,
    );
    if (!isRecord(answer) || !Array.isArray(answer.data)) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Codex returned an invalid list of MCP servers",
      });
    }
    for (const entry of answer.data) {
      const server = reported(entry, off);
      if (server && !input.ownNames.has(server.name)) servers.push(server);
    }
    cursor = typeof answer.nextCursor === "string" ? answer.nextCursor : null;
    if (cursor === null) break;
  }
  return servers;
}

/** Hears how each sign-in Codex started ended, which can be before its page is even known. */
export class CodexMcpSignIns {
  readonly #ended = new Map<string, HarnessAuthenticationResult>();
  #waiting:
    { readonly key: string; resolve(result: HarnessAuthenticationResult): void } | undefined;

  heard(method: string, params: unknown): void {
    if (method !== "mcpServer/oauthLogin/completed" || !isRecord(params)) return;
    const result: HarnessAuthenticationResult =
      params.success === true
        ? { status: "ready" }
        : {
            detail:
              (typeof params.error === "string" && params.error.trim().slice(0, 500)) ||
              "The sign-in was not completed",
            status: "failed",
          };
    // Older app-servers name only the server.
    for (const key of [params.loginId, params.name]) {
      if (typeof key !== "string") continue;
      this.#ended.set(key, result);
      if (this.#waiting?.key === key) this.#waiting.resolve(result);
    }
  }

  end(key: string): Promise<HarnessAuthenticationResult> {
    const ended = this.#ended.get(key);
    if (ended) return Promise.resolve(ended);
    return new Promise((resolve) => (this.#waiting = { key, resolve }));
  }
}

/** Signs in to one server. Takes over the client, and closes it once the sign-in is over. */
export async function signInToCodexMcpServer(
  client: CodexMcpClient,
  input: {
    readonly close: () => Promise<void>;
    readonly name: string;
    /** Rejects when the app-server ends by itself. */
    readonly lost: Promise<never>;
    readonly signIns: CodexMcpSignIns;
  },
): Promise<HarnessAuthenticationStart> {
  const { close, lost, name, signIns } = input;
  let started: unknown;
  try {
    started = await client.request("mcpServer/oauth/login", { name });
    if (!isRecord(started) || typeof started.authorizationUrl !== "string") {
      throw new OpensteerError({
        code: "harness_error",
        message: `Codex could not start the sign-in to ${name}`,
      });
    }
  } catch (error) {
    await close();
    throw error;
  }
  const { authorizationUrl, loginId } = started as { authorizationUrl: string; loginId?: unknown };
  return startMcpServerSignIn({
    close,
    ended: () => Promise.race([signIns.end(typeof loginId === "string" ? loginId : name), lost]),
    page: authorizationUrl,
    title: name,
  });
}
