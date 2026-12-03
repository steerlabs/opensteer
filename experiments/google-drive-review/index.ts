import { accountRouter, defineApp, defineProvider, oauth2, renameTools, withApprovals } from "apps";
import { mcpHealth, mcpRouter } from "apps/mcp";
import { always } from "apps/operations/approval";

const server = {
  url: "https://drivemcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});
const drive = defineProvider({
  name: "Google Drive",
  hosts: ["drivemcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/drive.file"],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    }),
  },
  health: (check) =>
    mcpHealth(check, {
      ...server,
      headers: headers(check.account),
      probe: {
        name: "list_recent_files",
        arguments: { pageSize: 1, excludeContentSnippets: true },
      },
    }),
});

const tools = {
  search_files: "query",
  list_recent_files: "query",
  get_file_metadata: "query",
  read_file_content: "query",
  create_file: "mutation",
  update_file: "mutation",
} as const;

export default defineApp(
  { user: { accounts: { drive: drive.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.drive ?? [],
      async (account) => {
        const router = await mcpRouter(
          { ...server, account, headers: headers(account), signal },
          tools,
        );
        return withApprovals(
          renameTools(router, (name) => (Object.hasOwn(tools, name) ? name : undefined)),
          (tool) => (tool.kind === "mutation" ? always() : undefined),
        );
      },
      { signal },
    ),
  }),
);
