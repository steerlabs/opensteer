import {
  accountRouter,
  array,
  decodeJson,
  defineApp,
  defineProvider,
  json,
  oauth2,
  object,
  query,
  router,
  string,
  type QueryContext,
} from "apps";

const customers = "https://googleads.googleapis.com/v26/customers";

function headers(token: string) {
  return { Authorization: `Bearer ${token}`, Accept: "application/json" };
}

function accessible({ fetch, signal }: Pick<QueryContext, "fetch" | "signal">, token: string) {
  return fetch(`${customers}:listAccessibleCustomers`, {
    signal,
    redirect: "manual",
    headers: headers(token),
  }).then((response) =>
    decodeJson(response, object({ resourceNames: array(string()).optional() })),
  );
}

const provider = defineProvider({
  name: "Google Ads Reporting",
  hosts: ["googleads.googleapis.com"],
  auth: {
    oauth: oauth2({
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
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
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
            (ctx) => accessible(ctx, token),
          ),
          search_stream: query(
            {
              description:
                "Run a GAQL SELECT report for a Google Ads customer. Use LIMIT to bound large reports.",
              input: object({
                customerId: string({ description: "The 10-digit customer ID, without hyphens." }),
                loginCustomerId: string({
                  description: "Optional 10-digit manager account ID, without hyphens.",
                }).optional(),
                query: string({
                  minLength: 1,
                  description: "Google Ads Query Language SELECT statement.",
                }),
              }),
            },
            async (ctx, { customerId, loginCustomerId, query }) => {
              if (
                !/^\d{10}$/u.test(customerId) ||
                (loginCustomerId !== undefined && !/^\d{10}$/u.test(loginCustomerId))
              )
                throw new Error("Google Ads customer IDs must be 10 digits without hyphens.");
              if (!/^\s*SELECT\s/iu.test(query) || query.length > 32_000)
                throw new Error("Provide a GAQL SELECT statement of at most 32000 characters.");
              const response = await ctx.fetch(
                `${customers}/${customerId}/googleAds:searchStream`,
                {
                  method: "POST",
                  signal: ctx.signal,
                  redirect: "manual",
                  headers: {
                    ...headers(token),
                    "Content-Type": "application/json",
                    ...(loginCustomerId === undefined
                      ? {}
                      : { "login-customer-id": loginCustomerId }),
                  },
                  body: JSON.stringify({ query }),
                },
              );
              return decodeJson(response, array(json()));
            },
          ),
        }),
      { signal },
    ),
  }),
);
