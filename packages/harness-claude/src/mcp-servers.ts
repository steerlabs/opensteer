import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import { OpensteerError } from "@opensteer/core";
import {
  mcpSignInRefused,
  startMcpServerSignIn,
  type HarnessAuthenticationStart,
  type HarnessMcpServer,
} from "@opensteer/harness";
import { delay } from "@opensteer/shared/delay";

/** A Claude Code started only for its MCP servers: no turn runs in it. */
export interface ClaudeMcpServerControl {
  status(): Promise<readonly McpServerStatus[]>;
  /** The page to sign in on; none when the server let Claude in without one. */
  authenticate(name: string): Promise<string | undefined>;
  close(): void;
}

/** How long servers get to answer; one that hasn't by then is reported as not answering. */
const settleTimeoutMs = 20_000;
const pollMs = 500;

/** How Claude names a server it didn't find in the person's own list, taken apart for a reader. */
function named(name: string): Pick<HarnessMcpServer, "name" | "origin" | "title"> {
  const connector = /^claude\.ai (?<title>.+)$/u.exec(name)?.groups?.title;
  if (connector) return { name, origin: "claude.ai", title: connector };
  const plugin = /^plugin:[^:]+:(?<title>.+)$/u.exec(name)?.groups?.title;
  if (plugin) return { name, origin: "Claude plugin", title: plugin };
  return { name, title: name };
}

function reported(server: McpServerStatus): HarnessMcpServer | undefined {
  const names = named(server.name);
  switch (server.status) {
    case "connected":
      return { ...names, status: "on" };
    case "needs-auth":
      // Claude lists every claude.ai connector there is, connected by the person or not.
      return names.origin === "claude.ai" ? undefined : { ...names, status: "sign-in" };
    case "failed":
      return { ...names, detail: server.error || "It didn't start", status: "failed" };
    case "pending":
      return { ...names, detail: "It didn't answer in time", status: "failed" };
    case "disabled":
      return undefined;
  }
}

async function settled(
  control: ClaudeMcpServerControl,
  signal: AbortSignal,
  waitsFor: (server: McpServerStatus) => boolean = () => true,
): Promise<readonly McpServerStatus[]> {
  const deadline = Date.now() + settleTimeoutMs;
  for (;;) {
    signal.throwIfAborted();
    const servers = await control.status();
    const connecting = servers.some((server) => server.status === "pending" && waitsFor(server));
    if (!connecting || Date.now() >= deadline) return servers;
    await delay(pollMs, signal);
  }
}

export async function listClaudeMcpServers(
  control: ClaudeMcpServerControl,
  input: {
    /** Opensteer's own servers replace the person's of the same name in every Run. */
    readonly ownNames: ReadonlySet<string>;
    readonly off: readonly string[];
    readonly signal: AbortSignal;
  },
): Promise<readonly HarnessMcpServer[]> {
  const off = new Set(input.off);
  const servers = (await settled(control, input.signal))
    .filter(({ name }) => !input.ownNames.has(name) && !off.has(name))
    .flatMap((server) => reported(server) ?? []);
  // Claude says nothing of a server it was told to leave out.
  return [...servers, ...input.off.map((name) => ({ ...named(name), status: "off" as const }))];
}

/** Signs in to one server. Takes over the control, and closes it once the sign-in is over. */
export async function signInToClaudeMcpServer(
  control: ClaudeMcpServerControl,
  name: string,
  signal: AbortSignal,
): Promise<HarnessAuthenticationStart> {
  const { title } = named(name);
  const find = (servers: readonly McpServerStatus[]) =>
    servers.find((server) => server.name === name);
  let authorizationUrl: string | undefined;
  try {
    // A sign-in begun while Claude still connects loses what that connection then clears.
    const found = find(await settled(control, signal, (server) => server.name === name));
    if (!found) {
      throw new OpensteerError({
        code: "not_found",
        message: `Claude no longer has an MCP server named ${title}`,
      });
    }
    if (found.status !== "connected") authorizationUrl = await control.authenticate(name);
    signal.throwIfAborted();
  } catch (error) {
    control.close();
    throw error;
  }
  if (authorizationUrl === undefined) {
    control.close();
    return { status: "ready" };
  }

  return startMcpServerSignIn({
    close: () => control.close(),
    ended: async (ending) => {
      for (;;) {
        await delay(pollMs, ending);
        const server = find(await control.status());
        if (server?.status === "connected") return { status: "ready" };
        if (server?.status === "failed" && server.error)
          return { detail: server.error, status: "failed" };
        if (!server || server.status === "failed" || server.status === "disabled")
          return mcpSignInRefused(title);
      }
    },
    page: authorizationUrl,
    title,
  });
}
