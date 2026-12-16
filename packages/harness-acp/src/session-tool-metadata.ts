import { meetsMinimumVersion } from "@opensteer/harness";
import type { AcpInspectionSnapshot } from "./types.js";

/** Antigravity 1.5.26 started loading client tools lazily. Advertise the actual
 * session servers on both new and resumed sessions. The protocol has no capability
 * bit for this extension. Adapted from T3 Code's AntigravityAcpSupport. */
export function sessionToolMetadata(
  agent: AcpInspectionSnapshot["agentInfo"],
  servers: readonly { readonly name: string }[],
) {
  if (agent?.name !== "Antigravity ACP Server" || !servers.length) return undefined;
  const version = agent.version.replace(/^agy_acp_server_/, "");
  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(version) || !meetsMinimumVersion(version, "1.5.26"))
    return undefined;
  return { antigravity: { eagerMcpServers: servers.map(({ name }) => name) } };
}
