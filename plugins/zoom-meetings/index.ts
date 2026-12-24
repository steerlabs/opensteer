import {
  accountRouter,
  array,
  decodeJson,
  defineApp,
  defineProvider,
  mutation,
  number,
  oauth2,
  object,
  query,
  router,
  string,
  type QueryContext,
} from "apps";
import { always } from "apps/operations/approval";

const api = "https://api.zoom.us/v2";
const myMeetings = "/users/me/meetings";

async function request(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  path: string,
  method: "GET" | "POST" | "PATCH" = "GET",
  settings?: object,
) {
  return fetch(api + path, {
    method,
    signal,
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(settings ? { "Content-Type": "application/json" } : {}),
    },
    ...(settings ? { body: JSON.stringify(settings) } : {}),
  });
}

const provider = defineProvider({
  name: "Zoom",
  hosts: ["api.zoom.us"],
  auth: {
    oauth: oauth2({
      managedProvider: "zoom-meetings",
      authorizationUrl: "https://zoom.us/oauth/authorize",
      tokenUrl: "https://zoom.us/oauth/token",
      revocationUrl: "https://zoom.us/oauth/revoke",
      tokenEndpointAuthMethod: "client_secret_basic",
      scopes: [
        "meeting:read:list_meetings",
        "meeting:read:meeting",
        "meeting:write:meeting",
        "meeting:update:meeting",
      ],
    }),
  },
  async health(check) {
    await decodeJson(
      await request(check, check.account.fields.access_token, `${myMeetings}?page_size=1`),
      object({ meetings: array(object({ id: number() })) }),
    );
  },
});

const meeting = object({
  id: number(),
  topic: string(),
  start_time: string().optional(),
  duration: number().optional(),
  timezone: string().optional(),
  join_url: string().optional(),
});
const id = string({ minLength: 1 });
const schedule = {
  topic: string({ minLength: 1 }),
  start: string({ description: "Meeting start time in UTC, as YYYY-MM-DDTHH:mm:ssZ." }),
  duration: number({ description: "Meeting duration in minutes, from 1 to 1440." }),
};

function meetingPath(id: string) {
  if (!/^\d{1,20}$/u.test(id)) throw new Error("Use a numeric Zoom meeting ID.");
  return `/meetings/${id}`;
}

function meetingSettings({
  topic,
  start,
  duration,
}: {
  topic: string;
  start: string;
  duration: number;
}) {
  const date = new Date(start);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(start) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString() !== start.replace(/Z$/u, ".000Z")
  ) {
    throw new Error("Use a valid UTC meeting start time.");
  }
  if (!Number.isInteger(duration) || duration < 1 || duration > 1440) {
    throw new Error("Use a whole number of minutes from 1 to 1440.");
  }
  if (topic.trim().length === 0 || topic.length > 200) {
    throw new Error("Use a meeting topic between 1 and 200 characters.");
  }
  return { topic, start_time: start, duration, timezone: "UTC" };
}

export default defineApp(
  { user: { accounts: { zoom: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.zoom ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          list_meetings: query(
            {
              description: "List scheduled meetings for the connected Zoom account.",
              input: object({ nextPageToken: string().optional() }),
            },
            async (ctx, { nextPageToken }) => {
              const params = new URLSearchParams({ type: "scheduled", page_size: "30" });
              if (nextPageToken) params.set("next_page_token", nextPageToken);
              return decodeJson(
                await request(ctx, token, `${myMeetings}?${params}`),
                object({ meetings: array(meeting), next_page_token: string().optional() }),
              );
            },
          ),
          get_meeting: query(
            {
              description: "Read meeting details and the attendee join link.",
              input: object({ id }),
            },
            async (ctx, { id }) => decodeJson(await request(ctx, token, meetingPath(id)), meeting),
          ),
          create_meeting: mutation(
            {
              description: "Schedule a Zoom meeting for the connected account.",
              input: object(schedule),
              approval: always(),
            },
            async (ctx, input) =>
              decodeJson(
                await request(ctx, token, myMeetings, "POST", {
                  type: 2,
                  ...meetingSettings(input),
                }),
                meeting,
              ),
          ),
          update_meeting: mutation(
            {
              description:
                "Change the topic, start time, and duration of a scheduled Zoom meeting.",
              input: object({ id, ...schedule }),
              approval: always(),
            },
            async (ctx, { id, ...input }) => {
              const response = await request(
                ctx,
                token,
                meetingPath(id),
                "PATCH",
                meetingSettings(input),
              );
              if (!response.ok) throw new Error(`Zoom update failed (HTTP ${response.status}).`);
              return { id, updated: true };
            },
          ),
        }),
      { signal },
    ),
  }),
);
