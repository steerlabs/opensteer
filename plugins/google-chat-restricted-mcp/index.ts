import { accountRouter, defineApp, defineProvider, oauth2, renameTools, ProviderError } from "apps";
import { mcpRouter } from "apps/mcp";

const server = {
  url: "https://chatmcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});

const tools = {
  list_messages: "query",
  search_messages: "query",
  search_conversations: "query",
} as const;

const provider = defineProvider({
  name: "Google Chat History",
  hosts: ["chatmcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-chat-restricted-mcp",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: [
        "https://www.googleapis.com/auth/chat.messages.readonly",
        "https://www.googleapis.com/auth/chat.spaces.readonly",
        // Without this, Google's server refuses to return conversations to Workspace accounts.
        "https://www.googleapis.com/auth/chat.memberships.readonly",
      ],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  // Passive: this profile has no non-interactive, account-wide read to probe.
  async health({ account }) {
    if (!account.fields.access_token) throw new ProviderError({ reason: "unauthorized" });
  },
});

export default defineApp(
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      async (account) => {
        const router = await mcpRouter(
          { ...server, account, headers: headers(account), signal },
          tools,
        );
        const allowed = renameTools(router, (name) =>
          Object.hasOwn(tools, name) ? name : undefined,
        );
        return allowed;
      },
      { signal },
    ),
  }),
);
