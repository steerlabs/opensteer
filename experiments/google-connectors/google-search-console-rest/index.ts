import {
  accountRouter,
  array,
  decodeJson,
  defineApp,
  defineProvider,
  json,
  number,
  oauth2,
  object,
  query,
  router,
  string,
  type QueryContext,
} from "apps";

const webmasters = "https://www.googleapis.com/webmasters/v3";
const inspection = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
const sites = webmasters + "/sites";

async function request(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  url: string,
  body?: object,
) {
  return decodeJson(
    await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      signal,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    json(),
  );
}

const provider = defineProvider({
  name: "Google Search Console",
  hosts: ["www.googleapis.com", "searchconsole.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-search-console-rest",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/webmasters.readonly"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  async health(check) {
    await request(check, check.account.fields.access_token, sites);
  },
});

const siteUrl = string({
  minLength: 1,
  description: "Exact property from list_sites, including sc-domain: or the URL prefix.",
});

function propertyPath(property: string) {
  if (!/^sc-domain:[a-z0-9.-]+$/iu.test(property) && !/^https?:\/\/\S+$/u.test(property))
    throw new Error("Use a Search Console domain or URL-prefix property from list_sites.");
  return `${sites}/${encodeURIComponent(property)}`;
}

export default defineApp(
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          list_sites: query(
            {
              description: "List Search Console properties accessible to this account.",
              input: object({}),
            },
            (ctx) => request(ctx, token, sites),
          ),
          query_search_analytics: query(
            {
              description: "Read Search performance for a property and date range.",
              input: object({
                siteUrl,
                startDate: string({ description: "Start date as YYYY-MM-DD." }),
                endDate: string({ description: "End date as YYYY-MM-DD." }),
                dimensions: array(string()).optional(),
                dimensionFilterGroups: array(
                  object({
                    groupType: string().optional(),
                    filters: array(
                      object({
                        dimension: string(),
                        operator: string().optional(),
                        expression: string(),
                      }),
                    ),
                  }),
                ).optional(),
                type: string({
                  description:
                    "Search type, such as web, image, video, news, discover, or googleNews.",
                }).optional(),
                startRow: number().default(0),
                rowLimit: number().default(100),
              }),
            },
            (ctx, { siteUrl, ...body }) => {
              if (
                !/^\d{4}-\d{2}-\d{2}$/u.test(body.startDate) ||
                !/^\d{4}-\d{2}-\d{2}$/u.test(body.endDate) ||
                body.startDate > body.endDate
              )
                throw new Error("Provide an ordered Search Console date range as YYYY-MM-DD.");
              if (
                !Number.isSafeInteger(body.startRow) ||
                body.startRow < 0 ||
                !Number.isSafeInteger(body.rowLimit) ||
                body.rowLimit < 1 ||
                body.rowLimit > 1_000
              )
                throw new Error(
                  "startRow must be nonnegative and rowLimit must be between 1 and 1000.",
                );
              return request(ctx, token, `${propertyPath(siteUrl)}/searchAnalytics/query`, body);
            },
          ),
          list_sitemaps: query(
            {
              description: "List sitemaps submitted for a Search Console property.",
              input: object({ siteUrl }),
            },
            (ctx, { siteUrl }) => request(ctx, token, `${propertyPath(siteUrl)}/sitemaps`),
          ),
          inspect_url: query(
            {
              description:
                "Read Google's existing index information for a URL in a Search Console property.",
              input: object({
                siteUrl,
                inspectionUrl: string(),
                languageCode: string().optional(),
              }),
            },
            (ctx, input) => {
              propertyPath(input.siteUrl);
              const url = new URL(input.inspectionUrl);
              if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
                throw new Error("inspectionUrl must be an HTTP or HTTPS page URL.");
              return request(ctx, token, inspection, input);
            },
          ),
        }),
      { signal },
    ),
  }),
);
