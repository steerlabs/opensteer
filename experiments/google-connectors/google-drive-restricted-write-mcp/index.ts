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

const tools = {
  search_files: "query",
  list_recent_files: "query",
  read_file_content: "query",
  download_file_content: "query",
  get_file_metadata: "query",
  get_file_permissions: "query",
  list_file_revisions: "query",
  list_shared_drives: "query",
  get_shared_drive_metadata: "query",
  create_file: "mutation",
  copy_file: "mutation",
  update_file: "mutation",
  trash_file: "mutation",
  upload_file_revision: "mutation",
  request_access: "mutation",
} as const;

const provider = defineProvider({
  name: "Google Drive Read and Write",
  hosts: ["drivemcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-drive-restricted-write-mcp",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/drive"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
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
