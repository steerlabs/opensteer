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
  url: "https://sheetsmcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});

const tools = {
  get_values: "query",
  get_spreadsheet: "query",
  update_spreadsheet: "mutation",
  update_values: "mutation",
  update_formulas: "mutation",
  insert_dimension: "mutation",
  copy_sheet_to_another_spreadsheet: "mutation",
  batch_clear_values: "mutation",
  append_values: "mutation",
} as const;

// A read-only deployment can pair spreadsheets.readonly with the two read tools.
const provider = defineProvider({
  name: "Google Sheets",
  hosts: ["sheetsmcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-sheets-mcp",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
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
