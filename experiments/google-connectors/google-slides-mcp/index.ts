import {
  accountRouter,
  defineApp,
  defineProvider,
  oauth2,
  renameTools,
  withApprovals,
  ProviderError,
} from "apps";
import { mcpRouter } from "apps/mcp";
import { always } from "apps/operations/approval";

const server = {
  url: "https://slidesmcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});

const tools = {
  read_presentation: "query",
  read_slide_page: "query",
  read_slide_page_thumbnail: "query",
  update_presentation: "mutation",
} as const;

// A read-only deployment can pair presentations.readonly with the three read tools.
const provider = defineProvider({
  name: "Google Slides",
  hosts: ["slidesmcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-slides-mcp",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/presentations"],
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
        return withApprovals(allowed, (tool) => (tool.kind === "mutation" ? always() : undefined));
      },
      { signal },
    ),
  }),
);
