import {
  accountRouter,
  decodeJson,
  defineApp,
  defineProvider,
  json,
  literal,
  number,
  oauth2,
  object,
  ProviderError,
  query,
  record,
  ResponseStatusError,
  router,
  string,
  type JsonObject,
  type QueryContext,
} from "apps";
import { workspaceMcpStopReason, workspaceMcpStopResult } from "apps/mcp";

const server = {
  url: "https://people.googleapis.com/mcp/v1",
  protocolVersion: "2026-07-28",
} as const;
const clientInfo = { name: "Opensteer", version: "0.1.0" };
type Method = "initialize" | "notifications/initialized" | "tools/call";

function post(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  method: Method,
  payload: JsonObject,
) {
  return fetch(server.url, {
    method: "POST",
    signal,
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Accept-Language": "en-US",
      "Content-Type": "application/json",
      "MCP-Method": method,
      "MCP-Protocol-Version": server.protocolVersion,
    },
    body: JSON.stringify({ jsonrpc: "2.0", method, ...payload }),
  });
}

async function searchContacts(ctx: QueryContext, token: string, input: JsonObject) {
  // People uses the initialize-style handshake for this protocol version.
  const initialized = await post(ctx, token, "initialize", {
    id: 1,
    params: { protocolVersion: server.protocolVersion, capabilities: {}, clientInfo },
  });
  await decodeJson(
    initialized,
    object({
      jsonrpc: literal("2.0"),
      id: literal(1),
      result: object({ protocolVersion: literal(server.protocolVersion) }),
    }),
  );
  const ready = await post(ctx, token, "notifications/initialized", {});
  if (ready.status !== 202) throw new ResponseStatusError({ status: ready.status });

  const response = await post(ctx, token, "tools/call", {
    id: 2,
    params: {
      name: "search_contacts",
      arguments: input,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": server.protocolVersion,
        "io.modelcontextprotocol/clientInfo": clientInfo,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
  const { result } = await decodeJson(
    response,
    object({
      jsonrpc: literal("2.0"),
      id: literal(2),
      result: record(json()),
    }),
  );
  const stop = workspaceMcpStopReason(result);
  if (stop !== undefined) return workspaceMcpStopResult(stop);
  if (result.isError === true) throw new Error("Google Contacts could not complete the search.");
  if (result.resultType === "input_required")
    throw new Error("Google Contacts returned an unsupported form.");
  return result;
}

// Workspace directory search would require a separate directory.readonly profile.
const provider = defineProvider({
  name: "Google Contacts",
  hosts: ["people.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-people-mcp",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/contacts.readonly"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  // Passive: skip background contact searches.
  async health({ account }) {
    if (!account.fields.access_token) throw new ProviderError({ reason: "unauthorized" });
  },
});

export default defineApp(
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          search_contacts: query(
            {
              description:
                "Search personal Google contacts. Show the matches and ask the user to confirm the intended person before passing contact details to another tool.",
              input: object({ query: string(), maxResults: number().default(10) }),
            },
            (ctx, input) => {
              if (
                !Number.isSafeInteger(input.maxResults) ||
                input.maxResults < 1 ||
                input.maxResults > 30
              )
                throw new Error("maxResults must be between 1 and 30.");
              return searchContacts(ctx, token, input);
            },
          ),
        }),
      { signal },
    ),
  }),
);
