import type { HarnessAuthenticationState, McpServer } from "@opensteer/protocol";

const servers: Readonly<Record<string, readonly McpServer[]>> = {
  claude: [
    { name: "github", status: "on", title: "github" },
    {
      name: "plugin:posthog:posthog",
      origin: "Claude plugin",
      status: "sign-in",
      title: "posthog",
    },
    { name: "claude.ai Linear", origin: "claude.ai", status: "on", title: "Linear" },
    { name: "plugin:vercel:vercel", origin: "Claude plugin", status: "off", title: "vercel" },
    { detail: "spawn uvx ENOENT", name: "database", status: "failed", title: "database" },
    { name: "cloudflare", status: "sign-in", title: "cloudflare" },
  ],
  codex: [
    { name: "github", status: "sign-in", title: "github" },
    { name: "docs", status: "on", title: "docs" },
    { fixed: true, name: "browser", origin: "Codex plugin", status: "on", title: "browser" },
  ],
};

/** The person's own MCP servers in the preview, whose sign-ins finish by themselves. */
export class MockMcpServers {
  readonly #accounts = new Map<string, readonly McpServer[]>();
  readonly #signIns = new Map<string, { readonly name: string; readonly startedAt: number }>();
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  list(account: { readonly driverKind: string; readonly id: string }): readonly McpServer[] {
    return this.#accounts.get(account.id) ?? servers[account.driverKind] ?? [];
  }

  set(
    account: { readonly driverKind: string; readonly id: string },
    name: string,
    status: McpServer["status"],
  ): void {
    this.#accounts.set(
      account.id,
      this.list(account).map((server) => (server.name === name ? { ...server, status } : server)),
    );
  }

  signIn(accountId: string, name: string): void {
    if (this.#signIns.get(accountId)?.name !== name)
      this.#signIns.set(accountId, { name, startedAt: this.#now() });
  }

  cancel(accountId: string): void {
    this.#signIns.delete(accountId);
  }

  /** Null when no server of the account is being signed in to. */
  authentication(
    account: { readonly driverKind: string; readonly id: string },
    submitted = false,
  ): HarnessAuthenticationState | null {
    const signIn = this.#signIns.get(account.id);
    if (!signIn) return null;
    if (!submitted && this.#now() - signIn.startedAt < 4_000)
      return {
        challenge: {
          authorizationUrl: "https://example.com/mock-sign-in",
          inputPrompt: "Paste the address your browser ended on",
          kind: "browser-code",
        },
        status: "pending",
      };
    this.#signIns.delete(account.id);
    this.set(account, signIn.name, "on");
    return { status: "ready" };
  }
}
