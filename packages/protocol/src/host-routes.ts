import { agentConnectionLegacyMcpPath } from "./agent-connections.js";
import { agentToolHostRoutePath } from "./agent-tool-relay.js";
import { browserAgentHostRoutePrefix } from "./browser-agent.js";

export const hostInternalRoutePaths = {
  agentTools: agentToolHostRoutePath,
  browserAgentPages: `${browserAgentHostRoutePrefix}/pages/bind`,
  appTunnel: "/internal/v1/apps/tunnel",
  /** Runners that predate session addressing: follows the Run's latest session. */
  browserCdp: "/internal/v1/browser-cdp",
  browserSessionActions: "/internal/v1/browser-actions/:sessionId",
  browserSessionBackend: "/internal/v1/browser-backend/:sessionId",
  browserSessionCdp: "/internal/v1/browser-cdp/:sessionId",
  browserSourcePair: "/internal/v1/browser-sources/pair",
  browserSourcePairChallenge: "/internal/v1/browser-sources/pair/challenge",
  browserSourceConnect: "/internal/v1/browser-sources/connect",
  computerUseDisplay: "/internal/v1/computer-use/display",
  plugins: "/internal/v1/plugin-cache/:digest",
  computerPluginPackages: "/internal/v1/computer-plugin-packages/:digest",
  mcp: agentConnectionLegacyMcpPath,
  mediaUplink: "/internal/v1/media",
  phoneUpdate: "/internal/v1/runners/agent-phone-update",
  runners: "/internal/v1/runners",
  runnerAuxiliary: "/internal/v1/runners/auxiliary/:module",
  shellConnect: "/internal/v1/shell/connect",
  shellData: "/internal/v1/shell/data",
  triggerCdp: "/internal/v1/trigger-cdp",
  triggerRevisionScript: "/internal/v1/triggers/revisions/:revisionId/script",
  watchCdp: "/internal/v1/watch-cdp",
} as const;

export const hostInternalRoutePatterns = Object.freeze(
  Object.values(hostInternalRoutePaths).map((path) => path.replace(/:[^/]+/gu, "*")),
);

export const runnerFileRoutePaths = {
  attachments: "/v1/runner/attachments",
  attachmentContent: "/v1/runner/attachments/:attachmentId/content",
  fileTransfer: "/v1/runner/file-transfers/:id",
} as const;

export function hostRoute(template: string, params: Readonly<Record<string, string>> = {}): string {
  const used = new Set<string>();
  const path = template.replace(/(^|\/):([^/]+)/gu, (_segment, prefix: string, name: string) => {
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    if (value === undefined) {
      throw new Error(`Missing route parameter "${name}" for "${template}"`);
    }
    used.add(name);
    return prefix + encodeURIComponent(value);
  });
  for (const name of Object.keys(params)) {
    if (!used.has(name)) {
      throw new Error(`Unused route parameter "${name}" for "${template}"`);
    }
  }
  return path;
}
