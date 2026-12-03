import {
  accountRouter,
  array,
  decodeJson,
  defineApp,
  defineProvider,
  literal,
  oauth2,
  object,
  renameTools,
  string,
  withApprovals,
} from "apps";
import { mcpRouter } from "apps/mcp";
import { always, type Approval } from "apps/operations/approval";

const server = {
  url: "https://gmailmcp.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const headers = (account: { readonly fields: { readonly access_token: string } }) => ({
  Authorization: `Bearer ${account.fields.access_token}`,
});
const tools = { send_message: "mutation" } as const;
const listResponse = object({
  jsonrpc: literal("2.0"),
  id: literal(1),
  result: object({ resultType: literal("complete"), tools: array(object({ name: string() })) }),
});

const gmail = defineProvider({
  name: "Gmail",
  hosts: ["gmailmcp.googleapis.com"],
  auth: {
    oauth: oauth2({
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/gmail.send"],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    }),
  },
  health: async ({ account, fetch, signal }) => {
    // Discovery is public, but Google validates a bearer supplied to tools/list.
    const response = await fetch(server.url, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: {
        ...headers(account),
        Accept: "application/json",
        "Accept-Language": "en-US",
        "Content-Type": "application/json",
        "MCP-Method": "tools/list",
        "MCP-Protocol-Version": server.protocolVersion,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": server.protocolVersion,
            "io.modelcontextprotocol/clientInfo": { name: "Opensteer", version: "0.1.0" },
            "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
          },
        },
      }),
    });
    const { result } = await decodeJson(response, listResponse);
    if (!result.tools.some(({ name }) => name === "send_message"))
      throw new Error("The Gmail MCP catalog does not contain send_message.");
  },
});

const approveSend = always();
const reviewMessage =
  (accountId: string): Approval =>
  (context) => {
    const message = context.toolInput;
    if (typeof message !== "object" || message === null) return "denied";
    const { to, cc, bcc, subject, body, htmlBody, draftId, includeSignature } = message as Record<
      string,
      unknown
    >;
    // Keep the account-wrapped arguments within the Host's full approval preview.
    if (
      draftId !== undefined ||
      includeSignature === true ||
      ![to, cc, bcc].some((recipients) => Array.isArray(recipients) && recipients.length > 0) ||
      typeof subject !== "string" ||
      ![body, htmlBody].some((content) => typeof content === "string" && content.length > 0) ||
      JSON.stringify({ accountId, input: message }, null, 2).length > 4_000
    )
      return "denied";
    return approveSend(context);
  };

export default defineApp(
  { user: { accounts: { gmail: gmail.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.gmail ?? [],
      async (account) => {
        const router = await mcpRouter(
          { ...server, account, headers: headers(account), signal },
          tools,
        );
        return withApprovals(
          renameTools(router, (name) => (Object.hasOwn(tools, name) ? name : undefined)),
          () => reviewMessage(account.id),
        );
      },
      { signal },
    ),
  }),
);
