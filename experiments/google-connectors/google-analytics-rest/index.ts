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

const admin = "https://analyticsadmin.googleapis.com/v1beta";
const data = "https://analyticsdata.googleapis.com/v1beta";

async function request(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  url: string | URL,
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
  name: "Google Analytics",
  hosts: ["analyticsadmin.googleapis.com", "analyticsdata.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-analytics-rest",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/analytics.readonly"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  async health(check) {
    await request(check, check.account.fields.access_token, `${admin}/accountSummaries?pageSize=1`);
  },
});

const propertyId = string({ description: "GA4 numeric property ID or properties/{id}." });
const fieldNames = array(string({ minLength: 1 }));
const reportFields = {
  propertyId,
  dimensions: fieldNames.optional(),
  metrics: fieldNames,
  dimensionFilter: json().optional(),
  metricFilter: json().optional(),
  orderBys: array(json()).optional(),
  limit: number().default(100),
};

function propertyPath(id: string) {
  if (!/^(?:properties\/)?[0-9]{1,20}$/u.test(id))
    throw new Error("Provide a numeric GA4 property ID.");
  return id.startsWith("properties/") ? id : `properties/${id}`;
}

function reportBody<
  T extends {
    readonly limit: number;
    readonly metrics: readonly string[];
    readonly dimensions?: readonly string[] | undefined;
  },
>({ metrics, dimensions, limit, ...body }: T) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1_000 ||
    metrics.length < 1 ||
    metrics.length > 10 ||
    (dimensions?.length ?? 0) > 9
  )
    throw new Error("Use 1–10 metrics, up to 9 dimensions, and a row limit of 1–1000.");
  return {
    ...body,
    metrics: metrics.map((name) => ({ name })),
    ...(dimensions === undefined ? {} : { dimensions: dimensions.map((name) => ({ name })) }),
    limit: String(limit),
  };
}

export default defineApp(
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          list_account_summaries: query(
            {
              description: "List GA4 account summaries and their properties.",
              input: object({ pageSize: number().default(50), pageToken: string().optional() }),
            },
            (ctx, { pageSize, pageToken }) => {
              if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200)
                throw new Error("pageSize must be between 1 and 200.");
              const url = new URL(`${admin}/accountSummaries`);
              url.searchParams.set("pageSize", String(pageSize));
              if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
              return request(ctx, token, url);
            },
          ),
          get_property: query(
            { description: "Read metadata for a GA4 property.", input: object({ propertyId }) },
            (ctx, { propertyId }) => request(ctx, token, `${admin}/${propertyPath(propertyId)}`),
          ),
          run_report: query(
            {
              description:
                "Run a historical GA4 report with selected dimensions, metrics, and date ranges.",
              input: object({
                ...reportFields,
                dateRanges: array(
                  object({ startDate: string(), endDate: string(), name: string().optional() }),
                ),
                offset: number().default(0),
              }),
            },
            (ctx, { propertyId, dateRanges, offset, ...input }) => {
              if (
                dateRanges.length < 1 ||
                dateRanges.length > 4 ||
                !Number.isSafeInteger(offset) ||
                offset < 0
              )
                throw new Error("Provide 1–4 date ranges and a nonnegative offset.");
              return request(ctx, token, `${data}/${propertyPath(propertyId)}:runReport`, {
                ...reportBody(input),
                dateRanges,
                offset: String(offset),
              });
            },
          ),
          run_realtime_report: query(
            {
              description:
                "Run a GA4 report for recent activity, optionally with explicit minute ranges.",
              input: object({
                ...reportFields,
                minuteRanges: array(
                  object({
                    startMinutesAgo: number(),
                    endMinutesAgo: number(),
                    name: string().optional(),
                  }),
                ).optional(),
              }),
            },
            (ctx, { propertyId, ...input }) =>
              request(
                ctx,
                token,
                `${data}/${propertyPath(propertyId)}:runRealtimeReport`,
                reportBody(input),
              ),
          ),
        }),
      { signal },
    ),
  }),
);
