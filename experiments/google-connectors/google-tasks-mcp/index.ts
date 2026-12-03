import { accountRouter, defineApp, defineProvider, oauth2, renameTools, withApprovals } from "apps";
import { mcpHealth, mcpRouter } from "apps/mcp";
import { always } from "apps/operations/approval";

const server = {
  url: "https://tasksmcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});

const tools = {
  list_task_lists: "query",
  list_tasks: "query",
  get_task: "query",
  create_task: "mutation",
  update_task: "mutation",
  delete_task: "mutation",
  undelete_task: "mutation",
  complete_task: "mutation",
  uncomplete_task: "mutation",
} as const;

const provider = defineProvider({
  name: "Google Tasks",
  hosts: ["tasksmcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-tasks-mcp",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/tasks"],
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
      probe: { name: "list_task_lists", arguments: { pageSize: 1 } },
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
