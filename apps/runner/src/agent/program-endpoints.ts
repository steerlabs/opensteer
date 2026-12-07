import type { HostTransport } from "@opensteer/runner-client";
import { BrowserCdpRelay } from "../browser/browser-cdp-relay.js";
import { CredentialProxy } from "../credentials/credential-proxy.js";
import type { ProgramEndpoints } from "./script-executor.js";

export interface ProgramEndpointSet {
  readonly endpoints: ProgramEndpoints;
  /** Authority ended: refuse new calls and end the open ones. */
  revoke(): void;
  close(): Promise<void>;
}

/**
 * What a Trigger or Watch program reaches Opensteer through. Its code is a
 * Workspace member's, so it never holds a Host token: tool calls go through a
 * loopback proxy that adds the current token, and the browser through a relay
 * whose path is its only key. The program's `token` fields carry the proxy's
 * secret, which works nowhere else.
 */
export async function startProgramEndpoints(input: {
  readonly hostTransport: HostTransport;
  readonly mode: "trigger" | "watch";
  readonly browserCdp: boolean;
  readonly resolveBrowserToken: () => string | Promise<string>;
  readonly resolveMcpToken: () => string | Promise<string>;
}): Promise<ProgramEndpointSet> {
  const proxy = new CredentialProxy({
    routes: { "agent-tools": { token: input.resolveMcpToken } },
    hostTransport: input.hostTransport,
  });
  const relay = input.browserCdp
    ? new BrowserCdpRelay({
        hostTransport: input.hostTransport,
        mode: input.mode,
        token: input.resolveBrowserToken,
      })
    : undefined;
  try {
    const proxied = await proxy.start();
    const browserCdpUrl = await relay?.start();
    return {
      async close() {
        await Promise.allSettled([proxy.close(), relay?.close()]);
      },
      endpoints: {
        ...(browserCdpUrl ? { browserCdp: { token: proxied.secret, url: browserCdpUrl } } : {}),
        mcp: { token: proxied.secret, url: proxied.urls["agent-tools"] },
      },
      revoke() {
        proxy.revoke();
        void relay?.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await Promise.allSettled([proxy.close(), relay?.close()]);
    throw error;
  }
}
