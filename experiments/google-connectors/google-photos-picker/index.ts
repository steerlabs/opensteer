import {
  accountRouter,
  array,
  boolean,
  decodeJson,
  defineApp,
  defineProvider,
  json,
  mutation,
  number,
  oauth2,
  object,
  ProviderError,
  query,
  ResponseStatusError,
  router,
  string,
  type JsonValue,
  type QueryContext,
} from "apps";
import { always } from "apps/operations/approval";

const origin = "https://photospicker.googleapis.com";
const base = origin + "/v1";
const provider = defineProvider({
  name: "Google Photos Picker",
  hosts: ["photospicker.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-photos-picker",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/photospicker.mediaitems.readonly"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  // A background health check never creates a user-facing session.
  async health({ account }) {
    if (!account.fields.access_token) throw new ProviderError({ reason: "unauthorized" });
  },
});

function request(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  endpoint: string | URL,
  method: "GET" | "POST" | "DELETE",
  body?: JsonValue,
) {
  const url = new URL(endpoint);
  if (url.origin !== origin || url.username || url.password)
    throw new Error("Unexpected Google Photos Picker API URL.");
  return fetch(url, {
    method,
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

const sessionResponse = object({
  id: string({ minLength: 1 }),
  pickerUri: string().optional(),
  pollingConfig: object({ pollInterval: string(), timeoutIn: string() }).optional(),
  expireTime: string().optional(),
  pickingConfig: json().optional(),
  mediaItemsSet: boolean().optional(),
});
const pickedMedia = object({
  mediaItems: array(
    object({
      id: string({ minLength: 1 }),
      createTime: string().optional(),
      type: string().optional(),
      mediaFile: object({
        baseUrl: string(),
        mimeType: string(),
        filename: string().optional(),
        mediaMetadata: json().optional(),
      }),
    }),
  ).optional(),
  nextPageToken: string().optional(),
});

const photosMediaHost = /^lh\d+\.(?:googleusercontent|ggpht)\.com$/u;
const dotSegment = /(?:^|\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|$)/iu;

function checkedLink(value: string, allowedHost: (hostname: string) => boolean) {
  if (/[\p{Cc}\s]/u.test(value))
    throw new Error("Unexpected URL in the Google Photos Picker response.");
  const url = new URL(value);
  const rawPath = /^https:\/\/[^/?#\\]+(\/[^?#]*)/iu.exec(value)?.[1];
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username ||
    url.password ||
    !allowedHost(url.hostname) ||
    url.pathname.length <= 1 ||
    !rawPath ||
    rawPath.includes("\\") ||
    dotSegment.test(rawPath)
  )
    throw new Error("Unexpected URL in the Google Photos Picker response.");
  return url.href;
}

function sessionPath(id: string) {
  if (!/^[A-Za-z0-9_=-]{1,1024}$/u.test(id))
    throw new Error("Use a Google Photos Picker session ID.");
  return `${base}/sessions/${encodeURIComponent(id)}`;
}

async function readSession(response: Awaited<ReturnType<typeof request>>) {
  const session = await decodeJson(response, sessionResponse);
  sessionPath(session.id);
  return {
    ...session,
    ...(session.pickerUri === undefined
      ? {}
      : {
          pickerUri: checkedLink(session.pickerUri, (host) => host === "photos.google.com"),
        }),
  };
}

const sessionId = string({
  minLength: 1,
  description: "Session ID returned by create_picker_session for this account.",
});

export default defineApp(
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          create_picker_session: mutation(
            {
              description:
                "Start a Google Photos Picker session. Open pickerUri for the user to select media.",
              input: object({}),
              approval: always(),
            },
            async (ctx) => readSession(await request(ctx, token, `${base}/sessions`, "POST", {})),
          ),
          get_picker_session: query(
            {
              description:
                "Check whether the user finished picking media. Follow the polling interval and session expiry.",
              input: object({ sessionId }),
            },
            async (ctx, { sessionId }) =>
              readSession(await request(ctx, token, sessionPath(sessionId), "GET")),
          ),
          list_picked_media_items: query(
            {
              description:
                "List selected media metadata once get_picker_session returns mediaItemsSet.",
              input: object({
                sessionId,
                pageSize: number().default(50),
                pageToken: string().optional(),
              }),
            },
            async (ctx, { sessionId, pageSize, pageToken }) => {
              sessionPath(sessionId);
              if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100)
                throw new Error("pageSize must be between 1 and 100.");
              const url = new URL(`${base}/mediaItems`);
              url.searchParams.set("sessionId", sessionId);
              url.searchParams.set("pageSize", String(pageSize));
              if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
              const result = await decodeJson(await request(ctx, token, url, "GET"), pickedMedia);
              const mediaItems = (result.mediaItems ?? []).map((item) => ({
                ...item,
                mediaFile: {
                  ...item.mediaFile,
                  baseUrl: checkedLink(item.mediaFile.baseUrl, (host) =>
                    photosMediaHost.test(host),
                  ),
                },
              }));
              return { ...result, mediaItems };
            },
          ),
          delete_picker_session: mutation(
            {
              description: "Delete a Picker session and end access to its selected media.",
              input: object({ sessionId }),
              approval: always(),
            },
            async (ctx, { sessionId }) => {
              const response = await request(ctx, token, sessionPath(sessionId), "DELETE");
              if (response.status < 200 || response.status >= 300)
                throw new ResponseStatusError({ status: response.status });
              return { deleted: true };
            },
          ),
        }),
      { signal },
    ),
  }),
);
