import { accountRouter, defineApp, defineProvider, oauth2, renameTools, withApprovals } from "apps";
import { mcpHealth, mcpRouter } from "apps/mcp";
import { always } from "apps/operations/approval";

const server = {
  url: "https://gmailmcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});

const tools = {
  list_drafts: "query",
  get_draft: "query",
  get_thread: "query",
  get_message: "query",
  search_threads: "query",
  list_labels: "query",
  list_filters: "query",
  create_draft: "mutation",
  update_draft: "mutation",
  send_message: "mutation",
  reply: "mutation",
  forward: "mutation",
  label_thread: "mutation",
  unlabel_thread: "mutation",
  trash_thread: "mutation",
  untrash_thread: "mutation",
  mark_thread_spam: "mutation",
  unmark_thread_spam: "mutation",
  label_message: "mutation",
  update_message_labels: "mutation",
  unlabel_message: "mutation",
  trash_message: "mutation",
  untrash_message: "mutation",
  mark_message_spam: "mutation",
  unmark_message_spam: "mutation",
  create_label: "mutation",
  update_label: "mutation",
} as const;

const provider = defineProvider({
  name: "Gmail Inbox",
  hosts: ["gmailmcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-gmail-restricted-mcp",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/gmail.modify"],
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
      probe: { name: "list_labels", arguments: {} },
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
