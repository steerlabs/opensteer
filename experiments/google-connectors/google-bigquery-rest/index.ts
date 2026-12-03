import {
  accountRouter,
  decodeJson,
  defineApp,
  defineProvider,
  json,
  number,
  oauth2,
  object,
  ProviderError,
  query,
  record,
  router,
  string,
  type JsonValue,
  type QueryContext,
} from "apps";

const projects = "https://bigquery.googleapis.com/bigquery/v2/projects";
const defaultBytes = 1_073_741_824;
const maximumBytes = 10 * defaultBytes;
const responseObject = record(json());

function fetchBigQuery(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  url: string | URL,
  body?: JsonValue,
) {
  return fetch(url, {
    method: body === undefined ? "GET" : "POST",
    signal,
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function request(
  ctx: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  url: string | URL,
  body?: JsonValue,
) {
  return decodeJson(await fetchBigQuery(ctx, token, url, body), responseObject);
}

const dryRunResponse = object({
  status: object({ errorResult: json().optional() }).optional(),
  statistics: object({
    totalBytesProcessed: string().optional(),
    query: object({
      statementType: string().optional(),
      totalBytesProcessed: string().optional(),
    }).optional(),
  }).optional(),
});

const provider = defineProvider({
  name: "Google BigQuery",
  hosts: ["bigquery.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-bigquery-rest",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      // jobs.insert requires this scope even for dry runs.
      scopes: ["https://www.googleapis.com/auth/bigquery"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  // A real metadata probe needs a project. Tool calls check access to the requested project.
  async health({ account }) {
    if (!account.fields.access_token) throw new ProviderError({ reason: "unauthorized" });
  },
});

const projectId = string({ description: "Explicit Google Cloud project ID or project number." });
const datasetId = string({ description: "BigQuery dataset ID in that project." });
const page = { maxResults: number().default(100), pageToken: string().optional() };

function projectPath(projectId: string) {
  // BigQuery also accepts legacy domain-scoped projects.
  if (!/^(?:[A-Za-z0-9.-]+:)?[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(projectId))
    throw new Error("Provide a valid Google Cloud project ID or project number.");
  return `${projects}/${encodeURIComponent(projectId)}`;
}

function datasetPath(projectId: string, datasetId: string) {
  if (!/^[A-Za-z0-9_]{1,1024}$/u.test(datasetId))
    throw new Error("Provide a valid BigQuery dataset ID.");
  return `${projectPath(projectId)}/datasets/${datasetId}`;
}

function rowLimit(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000)
    throw new Error("maxResults must be between 1 and 1000.");
  return value;
}

function paged(
  path: string,
  { maxResults, pageToken }: { maxResults: number; pageToken?: string | undefined },
) {
  const url = new URL(path);
  url.searchParams.set("maxResults", String(rowLimit(maxResults)));
  if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
  return url;
}

function requireSelect(sql: string) {
  const error = () =>
    new Error("Provide one GoogleSQL SELECT statement, optionally with a WITH clause.");
  if (sql.length > 100_000) throw error();
  // Ignore quote-delimited literals and comments when identifying the outer statement.
  // The provider's dry-run parser must independently confirm the statement type.
  const tokens =
    /--[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?\*\/|('{3}|"{3}|['"\x60])(?:\\[\s\S]|(?!\\|\1)[\s\S])*?\1|[A-Z_][A-Z0-9_]*|\S/giu;
  let first: string | undefined;
  let depth = 0;
  let select = false;
  let ended = false;
  for (const [raw] of sql.matchAll(tokens)) {
    if (raw.startsWith("--") || raw.startsWith("#") || raw.startsWith("/*")) continue;
    const token = raw.toUpperCase();
    if (ended) throw error();
    if (first === undefined) {
      first = token;
      if (first !== "SELECT" && first !== "WITH") throw error();
    }
    if (token === ";") {
      if (depth !== 0) throw error();
      ended = true;
      continue;
    }
    if (token === "(") depth += 1;
    if (token === ")") depth -= 1;
    if (depth < 0 || token === "'" || token === '"' || token === "\x60") throw error();
    if (depth === 0 && token === "SELECT") select = true;
    if (
      depth === 0 &&
      first === "WITH" &&
      !select &&
      /^(?:INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|EXPORT|CALL|TRUNCATE)$/u.test(token)
    )
      throw error();
  }
  if (!select || depth !== 0) throw error();
}

export default defineApp(
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          list_datasets: query(
            {
              description: "List datasets this account can see in a Google Cloud project.",
              input: object({ projectId, ...page }),
            },
            (ctx, { projectId, ...input }) =>
              request(ctx, token, paged(`${projectPath(projectId)}/datasets`, input)),
          ),
          list_tables: query(
            {
              description: "List tables and views in a BigQuery dataset.",
              input: object({ projectId, datasetId, ...page }),
            },
            (ctx, { projectId, datasetId, ...input }) =>
              request(ctx, token, paged(`${datasetPath(projectId, datasetId)}/tables`, input)),
          ),
          get_table: query(
            {
              description:
                "Get table metadata, including schema and partitioning, for a BigQuery table.",
              input: object({ projectId, datasetId, tableId: string() }),
            },
            (ctx, { projectId, datasetId, tableId }) => {
              if (!/^[\p{L}\p{M}\p{N}\p{Pc}\p{Pd}\p{Zs}]{1,1024}$/u.test(tableId))
                throw new Error("Provide a valid BigQuery table ID.");
              return request(
                ctx,
                token,
                `${datasetPath(projectId, datasetId)}/tables/${encodeURIComponent(tableId)}`,
              );
            },
          ),
          run_readonly_query: query(
            {
              description:
                "Run one GoogleSQL SELECT after a dry run. Returns one bounded result page or the job reference if still running.",
              input: object({
                projectId,
                query: string({
                  description:
                    "A single GoogleSQL SELECT statement, optionally with a WITH clause.",
                }),
                location: string({
                  description: "BigQuery processing location, such as US or europe-west1.",
                }).optional(),
                maximumBytesBilled: number({
                  description: "Maximum bytes billed. Defaults to 1 GiB and cannot exceed 10 GiB.",
                }).default(defaultBytes),
                maxResults: number().default(100),
              }),
            },
            async (ctx, input) => {
              const { projectId, maximumBytesBilled, location, maxResults } = input;
              requireSelect(input.query);
              if (
                !Number.isSafeInteger(maximumBytesBilled) ||
                maximumBytesBilled < 1 ||
                maximumBytesBilled > maximumBytes
              )
                throw new Error("maximumBytesBilled must be between 1 byte and 10 GiB.");
              if (location !== undefined && !/^[A-Za-z0-9-]{1,64}$/u.test(location))
                throw new Error("Provide a valid BigQuery location.");

              const project = projectPath(projectId);
              const path = `${project}/queries`;
              const queryConfig = {
                query: input.query,
                useLegacySql: false,
                maximumBytesBilled: String(maximumBytesBilled),
              };
              const body = {
                ...queryConfig,
                maxResults: rowLimit(maxResults),
                timeoutMs: 5_000,
                ...(location === undefined ? {} : { location }),
              };
              const { statistics, status } = await decodeJson(
                await fetchBigQuery(ctx, token, `${project}/jobs`, {
                  configuration: { query: queryConfig, dryRun: true },
                  ...(location === undefined
                    ? {}
                    : { jobReference: { projectId, jobId: crypto.randomUUID(), location } }),
                }),
                dryRunResponse,
              );
              if (status?.errorResult !== undefined)
                throw new Error("BigQuery could not complete the dry run.");
              if (statistics?.query?.statementType !== "SELECT")
                throw new Error("BigQuery did not verify that the query is a SELECT.");
              const totalBytesProcessed =
                statistics.query.totalBytesProcessed ?? statistics.totalBytesProcessed;
              if (totalBytesProcessed === undefined || !/^\d{1,19}$/u.test(totalBytesProcessed))
                throw new Error("BigQuery did not return a valid byte estimate for the query.");
              if (BigInt(totalBytesProcessed) > BigInt(maximumBytesBilled))
                throw new Error("The BigQuery estimate exceeds maximumBytesBilled.");

              const result = await request(ctx, token, path, body);
              if (result.jobComplete !== false) return result;
              const { jobReference } = result;
              if (
                typeof jobReference !== "object" ||
                jobReference === null ||
                !("jobId" in jobReference) ||
                typeof jobReference.jobId !== "string" ||
                !/^[A-Za-z0-9_-]{1,1024}$/u.test(jobReference.jobId)
              )
                return result;
              const results = paged(`${path}/${jobReference.jobId}`, { maxResults });
              results.searchParams.set("timeoutMs", "5000");
              const jobLocation =
                "location" in jobReference && typeof jobReference.location === "string"
                  ? jobReference.location
                  : location;
              if (jobLocation !== undefined) results.searchParams.set("location", jobLocation);
              return request(ctx, token, results);
            },
          ),
        }),
      { signal },
    ),
  }),
);
