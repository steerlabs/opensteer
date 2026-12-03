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

const base = "https://youtube.googleapis.com/youtube/v3";
const channelFields = { part: "snippet,contentDetails,statistics", mine: "true" };

function request(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  endpoint: "channels" | "playlists" | "playlistItems" | "videos" | "search",
  parameters: Record<string, string>,
) {
  const url = new URL(`${base}/${endpoint}`);
  url.search = new URLSearchParams(parameters).toString();
  return fetch(url, {
    signal,
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  }).then((response) => decodeJson(response, json()));
}

const provider = defineProvider({
  name: "YouTube Data",
  hosts: ["youtube.googleapis.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "google-youtube-rest",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["https://www.googleapis.com/auth/youtube.readonly"],
      authorizationParams: {
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
      },
    }),
  },
  async health(check) {
    await request(check, check.account.fields.access_token, "channels", {
      part: "id",
      mine: "true",
      maxResults: "1",
    });
  },
});

const page = { maxResults: number().default(25), pageToken: string().optional() };
function paging({ maxResults, pageToken }: { maxResults: number; pageToken?: string | undefined }) {
  if (!Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 50)
    throw new Error("maxResults must be between 1 and 50.");
  return { maxResults: String(maxResults), ...(pageToken === undefined ? {} : { pageToken }) };
}

export default defineApp(
  { user: { accounts: { google: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.google ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          list_my_channels: query(
            {
              description: "List channels associated with the connected YouTube account.",
              input: object(page),
            },
            (ctx, input) => request(ctx, token, "channels", { ...channelFields, ...paging(input) }),
          ),
          list_playlists: query(
            {
              description:
                "List playlists on a channel. Omit channelId to list the connected account's playlists.",
              input: object({ ...page, channelId: string({ minLength: 1 }).optional() }),
            },
            (ctx, { channelId, ...input }) =>
              request(ctx, token, "playlists", {
                part: "snippet,contentDetails",
                ...(channelId === undefined ? { mine: "true" } : { channelId }),
                ...paging(input),
              }),
          ),
          list_playlist_items: query(
            {
              description: "List videos in a YouTube playlist.",
              input: object({ ...page, playlistId: string({ minLength: 1 }) }),
            },
            (ctx, { playlistId, ...input }) =>
              request(ctx, token, "playlistItems", {
                part: "snippet,contentDetails",
                playlistId,
                ...paging(input),
              }),
          ),
          get_videos: query(
            {
              description: "Get metadata, statistics, and duration for up to 50 YouTube video IDs.",
              input: object({ videoIds: array(string({ minLength: 1 })) }),
            },
            (ctx, { videoIds }) => {
              if (
                videoIds.length < 1 ||
                videoIds.length > 50 ||
                videoIds.some((id) => !/^[A-Za-z0-9_-]{11}$/u.test(id))
              )
                throw new Error("Provide 1–50 valid YouTube video IDs.");
              return request(ctx, token, "videos", {
                part: "snippet,contentDetails,statistics",
                id: videoIds.join(","),
              });
            },
          ),
          search_videos: query(
            {
              description: "Search YouTube for videos by keyword.",
              input: object({
                ...page,
                query: string({ minLength: 1 }),
                channelId: string({ minLength: 1 }).optional(),
              }),
            },
            (ctx, { query, channelId, ...input }) =>
              request(ctx, token, "search", {
                part: "snippet",
                type: "video",
                q: query,
                ...paging(input),
                ...(channelId === undefined ? {} : { channelId }),
              }),
          ),
        }),
      { signal },
    ),
  }),
);
