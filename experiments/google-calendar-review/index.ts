import { accountRouter, defineApp, defineProvider, oauth2, renameTools, withApprovals } from "apps";
import { mcpHealth, mcpRouter } from "apps/mcp";
import { always } from "apps/operations/approval";

const server = {
  url: "https://calendarmcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});
const calendar = defineProvider({
  name: "Google Calendar",
  hosts: ["calendarmcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/calendar.events"],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    }),
  },
  health: (check) =>
    mcpHealth(check, {
      ...server,
      headers: headers(check.account),
      probe: { name: "list_events", arguments: { calendarId: "primary", pageSize: 1 } },
    }),
});

const tools = {
  list_events: "query",
  create_event: "mutation",
  update_event: "mutation",
  delete_event: "mutation",
} as const;

export default defineApp(
  { user: { accounts: { calendar: calendar.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.calendar ?? [],
      async (account) => {
        const router = await mcpRouter(
          { ...server, account, headers: headers(account), signal },
          tools,
        );
        return withApprovals(
          renameTools(router, (name) => (Object.hasOwn(tools, name) ? name : undefined)),
          (_tool, name) => (name === "list_events" ? undefined : always()),
        );
      },
      { signal },
    ),
  }),
);
