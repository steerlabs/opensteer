import { OpensteerError } from "@opensteer/core";
import {
  mcpSignInRefused,
  startMcpServerSignIn,
  type HarnessAuthenticationStart,
  type HarnessMcpServer,
} from "@opensteer/harness";
import { delay } from "@opensteer/shared/delay";
import { isRecord } from "@opensteer/shared/isRecord";
import type { OpencodeApi } from "./api.js";
import type { OpencodePermissionRule } from "./configuration.js";

/** The part of an OpenCode server the person's MCP servers need. */
export type OpencodeMcpApi = Pick<
  OpencodeApi,
  "config" | "integration" | "mcp" | "oauthAttempt" | "startOauth"
>;

/** How long servers get to answer; one that hasn't by then is reported as not answering. */
const settleTimeoutMs = 20_000;
const pollMs = 250;

/** An OpenCode that just started names no server at all until it has read its configuration. */
async function settled(
  api: OpencodeMcpApi,
  signal: AbortSignal,
  waitsFor: (name: string) => boolean = () => true,
) {
  const configured = (await api.config()).some(
    ({ info }) =>
      isRecord(info?.mcp) && isRecord(info.mcp.servers) && Object.keys(info.mcp.servers).length > 0,
  );
  const deadline = Date.now() + settleTimeoutMs;
  for (;;) {
    const servers = await api.mcp();
    const starting =
      servers.length === 0
        ? configured
        : servers.some(({ name, status }) => status.status === "pending" && waitsFor(name));
    if (!starting || Date.now() >= deadline) return servers;
    await delay(pollMs, signal);
  }
}

export async function listOpencodeMcpServers(
  api: OpencodeMcpApi,
  off: readonly string[],
  signal: AbortSignal,
): Promise<readonly HarnessMcpServer[]> {
  return (await settled(api, signal)).flatMap(({ name, status }): HarnessMcpServer[] => {
    const names = { name, title: name };
    // Off in OpenCode itself.
    if (status.status === "disabled") return [];
    if (off.includes(name)) return [{ ...names, status: "off" }];
    switch (status.status) {
      case "connected":
        return [{ ...names, status: "on" }];
      case "needs_auth":
        return [{ ...names, status: "sign-in" }];
      case "pending":
        return [{ ...names, detail: "It didn't answer in time", status: "failed" }];
      default:
        return [{ ...names, detail: status.error || "It didn't start", status: "failed" }];
    }
  });
}

/** Signs in to one server. Takes over the OpenCode asked, and closes it once the sign-in is over. */
export async function signInToOpencodeMcpServer(
  api: OpencodeMcpApi,
  input: {
    readonly close: () => Promise<void>;
    readonly name: string;
    readonly signal: AbortSignal;
  },
): Promise<HarnessAuthenticationStart> {
  const { close, name, signal } = input;
  try {
    const server = (await settled(api, signal, (waiting) => waiting === name)).find(
      (candidate) => candidate.name === name,
    );
    if (!server) {
      throw new OpensteerError({
        code: "not_found",
        message: `OpenCode no longer has an MCP server named ${name}`,
      });
    }
    if (server.status.status === "connected") {
      await close();
      return { status: "ready" };
    }
    const integration = server.integrationID;
    const method =
      integration &&
      (await api.integration(integration)).methods.find(({ type }) => type === "oauth")?.id;
    if (!integration || !method) {
      throw new OpensteerError({
        code: "conflict",
        message: `${name} offers no sign-in${server.status.error ? `: ${server.status.error}` : ""}`,
      });
    }
    const attempt = await api.startOauth(integration, method);
    return await startMcpServerSignIn({
      close,
      ended: async (ending) => {
        for (;;) {
          await delay(pollMs, ending);
          const { status } = await api.oauthAttempt(integration, attempt.attemptID);
          if (status === "complete") return { status: "ready" };
          if (status !== "pending") return mcpSignInRefused(name);
        }
      },
      page: attempt.url,
      title: name,
    });
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Hides servers from one conversation, as another conversation's Opensteer tools are hidden from
 * it: every task of an account shares one OpenCode, which keeps them running. OpenCode names a
 * tool after its server, with every character it can't use there as an underscore, and goes by
 * the last rule that fits. So a server whose name goes on from a hidden one's is let back in.
 */
export function leaveOutOpencodeMcpServers(
  off: readonly string[],
  servers: readonly string[],
  otherwise: OpencodePermissionRule["effect"],
): OpencodePermissionRule[] {
  const tools = (name: string) => `${name.replace(/[^a-zA-Z0-9_-]/gu, "_")}_`;
  const hidden = off.map(tools);
  const kept = servers
    .filter((name) => !off.includes(name))
    .map(tools)
    .filter((name) => hidden.some((other) => name !== other && name.startsWith(other)));
  return [
    ...hidden.map((name) => ({ effect: "deny" as const, name })),
    ...kept.map((name) => ({ effect: otherwise, name })),
  ]
    .toSorted((a, b) => a.name.length - b.name.length)
    .map(({ effect, name }) => ({ action: `${name}*`, effect, resource: "*" }));
}
