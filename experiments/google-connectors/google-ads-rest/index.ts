import {
  accountRouter,
  array,
  decodeJson,
  defineApp,
  defineProvider,
  header,
  json,
  number,
  oauth2,
  object,
  query,
  router,
  secrets,
  string,
  type AccountOf,
  type QueryContext,
} from "apps";

const host = "googleads.googleapis.com";
const customers = `https://${host}/v26/customers`;
const maxProviderRows = 10_000;
const maxPageBytes = 16 * 1024 * 1024;

const legacyProvider = defineProvider({
  name: "Google Ads Legacy Developer Token",
  hosts: [host],
  auth: {
    token: secrets({
      label: "Developer token",
      fields: object({
        developer_token: string({
          minLength: 1,
          description:
            "Optional legacy token from the Google Ads API Center. Cloud project access works without it.",
        }),
      }),
      request: ({ developer_token }) => [header("developer-token", developer_token)],
    }),
  },
});

function headers(token: string, legacy: readonly AccountOf<typeof legacyProvider>[] = []) {
  if (legacy.length > 1) throw new Error("Link at most one Google Ads legacy developer token.");
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    ...legacy[0]?.headers(),
  };
}

function accessible(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  legacy?: readonly AccountOf<typeof legacyProvider>[],
) {
  return fetch(`${customers}:listAccessibleCustomers`, {
    signal,
    redirect: "manual",
    headers: headers(token, legacy),
  }).then((response) =>
    decodeJson(response, object({ resourceNames: array(string()).optional() })),
  );
}

const searchPage = object({
  results: array(json()).default([]),
  nextPageToken: string().optional(),
  totalResultsCount: string().default("0"),
});

function decodePageToken(token: string | undefined) {
  if (token === undefined) return { offset: 0, providerToken: "" };
  const separator = token.indexOf(":");
  const offsetText = token.slice(0, separator);
  const offset = Number(offsetText);
  if (separator < 1 || !/^\d{1,4}$/u.test(offsetText) || offset >= maxProviderRows)
    throw new Error("Provide a pageToken returned by a previous Google Ads search.");
  return { offset, providerToken: token.slice(separator + 1) };
}

function decodeSearchPage(response: Response) {
  if (!response.ok || response.body === null) return decodeJson(response, searchPage);

  let bytes = 0;
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) {
        bytes += chunk.byteLength;
        if (bytes > maxPageBytes)
          throw new Error(
            "The Google Ads page exceeds 16 MiB. Narrow the report columns or filters.",
          );
        output.enqueue(chunk);
      },
    }),
  );
  return decodeJson(new Response(bounded, { status: response.status }), searchPage);
}

const provider = defineProvider({
  name: "Google Ads Reporting",
  hosts: [host],
  auth: {
    oauth: oauth2({
      managedProvider: "google-ads-rest",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/adwords"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  async health(check) {
    await accessible(check, check.account.fields.access_token);
  },
});

export default defineApp(
  {
    app: { accounts: { legacyDeveloperToken: legacyProvider.many() } },
    user: { accounts: { google: provider.many() } },
  },
  async ({ app, user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          list_accessible_customers: query(
            {
              description:
                "List Google Ads customer accounts directly accessible to the connected user.",
              input: object({}),
            },
            (ctx) => accessible(ctx, token, app.accounts.legacyDeveloperToken),
          ),
          search: query(
            {
              description:
                "Run a GAQL SELECT report for a Google Ads customer and return one bounded page.",
              input: object({
                customerId: string({ description: "The 10-digit customer ID, without hyphens." }),
                loginCustomerId: string({
                  description: "Optional 10-digit manager account ID, without hyphens.",
                }).optional(),
                query: string({
                  minLength: 1,
                  description: "Google Ads Query Language SELECT statement.",
                }),
                pageSize: number({
                  description: "Rows to return per call, from 1 to 100. Defaults to 50.",
                }).default(50),
                pageToken: string({
                  description:
                    "Pass nextPageToken from the previous call with the same query and customer.",
                }).optional(),
              }),
            },
            async (ctx, { customerId, loginCustomerId, query, pageSize, pageToken }) => {
              if (
                !/^\d{10}$/u.test(customerId) ||
                (loginCustomerId !== undefined && !/^\d{10}$/u.test(loginCustomerId))
              )
                throw new Error("Google Ads customer IDs must be 10 digits without hyphens.");
              if (!/^\s*SELECT\s/iu.test(query) || query.length > 32_000)
                throw new Error("Provide a GAQL SELECT statement of at most 32000 characters.");
              if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)
                throw new Error("pageSize must be an integer between 1 and 100.");
              const { offset, providerToken } = decodePageToken(pageToken);
              const response = await ctx.fetch(`${customers}/${customerId}/googleAds:search`, {
                method: "POST",
                signal: ctx.signal,
                redirect: "manual",
                headers: {
                  ...headers(token, app.accounts.legacyDeveloperToken),
                  "Content-Type": "application/json",
                  ...(loginCustomerId === undefined
                    ? {}
                    : { "login-customer-id": loginCustomerId }),
                },
                body: JSON.stringify({
                  query,
                  searchSettings: { returnTotalResultsCount: true },
                  ...(providerToken === "" ? {} : { pageToken: providerToken }),
                }),
              });
              // Google fixes the upstream page size. Paginate within it before asking for the next one.
              const { results, nextPageToken, totalResultsCount } =
                await decodeSearchPage(response);
              if (offset > 0 && offset >= results.length)
                throw new Error(
                  "The Google Ads page changed. Restart the search to get a new page token.",
                );
              const end = offset + pageSize;
              const next =
                end < results.length
                  ? `${end}:${providerToken}`
                  : nextPageToken
                    ? `0:${nextPageToken}`
                    : undefined;
              return {
                results: results.slice(offset, end),
                ...(next === undefined ? {} : { nextPageToken: next }),
                totalResultsCount,
              };
            },
          ),
        }),
      { signal },
    ),
  }),
);
