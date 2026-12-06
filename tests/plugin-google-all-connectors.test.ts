import { readFile, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { defineApp, defineProvider, oauth2, router } from "apps";
import { workspaceMcpServers } from "apps/contracts";
import { createAppHandler, hostContext, type HostContext } from "apps/host";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CatalogFeed, CatalogFeedSource } from "@opensteer/plugin-engine-catalog/contracts";
import { providerScenario } from "../apps/control-plane/src/auth/hosted-oauth-broker-provider.test-support.ts";
import { HostedOAuthProviderRegistrySchema } from "../apps/control-plane/src/auth/hosted-oauth-provider-registry.ts";
import calendarOAuth from "../deploy/account/oauth-google-calendar-mcp.json" with { type: "json" };
import driveOAuth from "../deploy/account/oauth-google-drive-mcp.json" with { type: "json" };
import gmailOAuth from "../deploy/account/oauth-google-gmail-mcp.json" with { type: "json" };
import rolloutOAuth from "../deploy/account/oauth-google-rollout.json" with { type: "json" };
import legacyOAuth from "../deploy/account/oauth-providers.json" with { type: "json" };
import docs from "../experiments/google-connectors/google-docs-mcp/index.ts";
import sheets from "../experiments/google-connectors/google-sheets-mcp/index.ts";
import slides from "../experiments/google-connectors/google-slides-mcp/index.ts";
import tasks from "../experiments/google-connectors/google-tasks-mcp/index.ts";
import people from "../experiments/google-connectors/google-people-mcp/index.ts";
import chat from "../experiments/google-connectors/google-chat-mcp/index.ts";
import gmail from "../experiments/google-connectors/google-gmail-mcp/index.ts";
import drive from "../experiments/google-connectors/google-drive-mcp/index.ts";
import photos from "../experiments/google-connectors/google-photos-picker/index.ts";
import consoleApp from "../experiments/google-connectors/google-search-console-rest/index.ts";
import analytics from "../experiments/google-connectors/google-analytics-rest/index.ts";
import bigquery from "../experiments/google-connectors/google-bigquery-rest/index.ts";
import youtube from "../experiments/google-connectors/google-youtube-rest/index.ts";
import ads from "../experiments/google-connectors/google-ads-rest/index.ts";
import gmailRestricted from "../experiments/google-connectors/google-gmail-restricted-mcp/index.ts";
import driveRestrictedRead from "../experiments/google-connectors/google-drive-restricted-read-mcp/index.ts";
import driveRestrictedWrite from "../experiments/google-connectors/google-drive-restricted-write-mcp/index.ts";
import chatRestricted from "../experiments/google-connectors/google-chat-restricted-mcp/index.ts";
import { exportCatalogEntries } from "../scripts/google-connectors/export-catalog-entries.ts";
import type { ElicitationResponse } from "../packages/plugin-engine/apps/src/contracts/elicitation.ts";
import {
  DeclaredRequirements,
  type HostRequest,
} from "../packages/plugin-engine/apps/src/contracts/host.ts";
import type { JsonObject } from "../packages/plugin-engine/apps/src/contracts/schema.ts";
import {
  FirstPartyOAuthClient,
  OAuthTokenServer,
} from "../packages/plugin-engine/sdk/src/contracts/oauth.ts";
import { selectFirstPartyOAuthClient } from "../packages/plugin-engine/sdk/src/implementation/oauth-client-selection.ts";

const token = "fixture-token";
const accountId = "acc_google_suite";
const protocolVersion = "2026-07-28";
const authPrefix = "https://www.googleapis.com/auth/";
const sourceRoot = new URL("../experiments/google-connectors/", import.meta.url);

type Profile = {
  readonly id: string;
  readonly app: unknown;
  readonly track: "2a" | "2b" | "3";
  readonly hosts: readonly string[];
  readonly scopes: readonly string[];
  readonly reads: readonly string[];
  readonly writes: readonly string[];
};
type McpProfile = Profile & {
  readonly health?: readonly [name: string, args: JsonObject];
  readonly upstreamOnly?: readonly string[];
};

const driveFileReads = [
  "search_files",
  "list_recent_files",
  "read_file_content",
  "download_file_content",
  "get_file_metadata",
  "get_file_permissions",
  "list_file_revisions",
];
const sharedDriveReads = ["list_shared_drives", "get_shared_drive_metadata"];
const driveWrites = [
  "create_file",
  "copy_file",
  "update_file",
  "trash_file",
  "upload_file_revision",
  "request_access",
];
const unqualifiedDriveWrites = ["add_comment_reply", "resolve_comment_thread", "share_file"];
const driveProbe = ["list_recent_files", { pageSize: 1, excludeContentSnippets: true }] as const;
const gmailReads = [
  "list_drafts",
  "get_draft",
  "get_thread",
  "get_message",
  "search_threads",
  "list_labels",
  "list_filters",
];
const gmailWrites = [
  "create_draft",
  "update_draft",
  "send_message",
  "reply",
  "forward",
  "label_thread",
  "unlabel_thread",
  "trash_thread",
  "untrash_thread",
  "mark_thread_spam",
  "unmark_thread_spam",
  "label_message",
  "update_message_labels",
  "unlabel_message",
  "trash_message",
  "untrash_message",
  "mark_message_spam",
  "unmark_message_spam",
  "create_label",
  "update_label",
];
const otherGmailWrites = [
  "apply_sensitive_thread_label",
  "apply_sensitive_message_label",
  "create_filter",
];
const chatSpaces = ["search_conversations"];
const chatHistory = ["list_messages", "search_messages"];
const chatOther = [
  "get_notification_settings",
  "mark_as_read",
  "mark_as_unread",
  "update_notification_settings",
];

const workspace: readonly McpProfile[] = [
  {
    id: "google-docs-mcp",
    app: docs,
    track: "2a",
    hosts: ["docsmcp.googleapis.com"],
    scopes: ["documents"],
    reads: ["read_doc"],
    writes: ["update_doc"],
  },
  {
    id: "google-sheets-mcp",
    app: sheets,
    track: "2a",
    hosts: ["sheetsmcp.googleapis.com"],
    scopes: ["spreadsheets"],
    reads: ["get_values", "get_spreadsheet"],
    writes: [
      "update_spreadsheet",
      "update_values",
      "update_formulas",
      "insert_dimension",
      "copy_sheet_to_another_spreadsheet",
      "batch_clear_values",
      "append_values",
    ],
  },
  {
    id: "google-slides-mcp",
    app: slides,
    track: "2a",
    hosts: ["slidesmcp.googleapis.com"],
    scopes: ["presentations"],
    reads: ["read_presentation", "read_slide_page", "read_slide_page_thumbnail"],
    writes: ["update_presentation"],
  },
  {
    id: "google-tasks-mcp",
    app: tasks,
    track: "2a",
    hosts: ["tasksmcp.googleapis.com"],
    scopes: ["tasks"],
    reads: ["list_task_lists", "list_tasks", "get_task"],
    writes: [
      "create_task",
      "update_task",
      "delete_task",
      "undelete_task",
      "complete_task",
      "uncomplete_task",
    ],
    health: ["list_task_lists", { pageSize: 1 }],
  },
  {
    id: "google-people-mcp",
    app: people,
    track: "2a",
    hosts: ["people.googleapis.com"],
    scopes: ["contacts.readonly"],
    reads: ["search_contacts"],
    writes: [],
    upstreamOnly: ["search_directory_people", "get_user_profile"],
  },
  {
    id: "google-chat-mcp",
    app: chat,
    track: "2a",
    hosts: ["chatmcp.googleapis.com"],
    scopes: ["chat.spaces.readonly"],
    reads: chatSpaces,
    writes: [],
    upstreamOnly: ["send_message", "list_memberships", ...chatHistory, ...chatOther],
  },
  {
    id: "google-gmail-mcp",
    app: gmail,
    track: "2a",
    hosts: ["gmailmcp.googleapis.com"],
    scopes: ["gmail.send"],
    reads: [],
    writes: ["send_message"],
    upstreamOnly: [
      ...gmailReads,
      ...gmailWrites.filter((name) => name !== "send_message"),
      ...otherGmailWrites,
    ],
  },
  {
    id: "google-drive-mcp",
    app: drive,
    track: "2a",
    hosts: ["drivemcp.googleapis.com"],
    scopes: ["drive.file"],
    reads: driveFileReads,
    writes: driveWrites,
    upstreamOnly: [...sharedDriveReads, ...unqualifiedDriveWrites],
  },
  {
    id: "google-gmail-restricted-mcp",
    app: gmailRestricted,
    track: "3",
    hosts: ["gmailmcp.googleapis.com"],
    scopes: ["gmail.modify"],
    reads: gmailReads,
    writes: gmailWrites,
    upstreamOnly: otherGmailWrites,
    health: ["list_labels", {}],
  },
  {
    id: "google-drive-restricted-read-mcp",
    app: driveRestrictedRead,
    track: "3",
    hosts: ["drivemcp.googleapis.com"],
    scopes: ["drive.readonly"],
    reads: [...driveFileReads, ...sharedDriveReads],
    writes: [],
    upstreamOnly: [...driveWrites, ...unqualifiedDriveWrites],
    health: driveProbe,
  },
  {
    id: "google-drive-restricted-write-mcp",
    app: driveRestrictedWrite,
    track: "3",
    hosts: ["drivemcp.googleapis.com"],
    scopes: ["drive"],
    reads: [...driveFileReads, ...sharedDriveReads],
    writes: driveWrites,
    upstreamOnly: unqualifiedDriveWrites,
    health: driveProbe,
  },
  {
    id: "google-chat-restricted-mcp",
    app: chatRestricted,
    track: "3",
    hosts: ["chatmcp.googleapis.com"],
    scopes: ["chat.messages.readonly", "chat.spaces.readonly"],
    reads: [...chatHistory, ...chatSpaces],
    writes: [],
    upstreamOnly: ["send_message", "list_memberships", ...chatOther],
  },
];

type RestTool = readonly [
  name: string,
  input: JsonObject,
  method: string,
  url: string,
  response?: unknown,
];
type RestProfile = Omit<Profile, "reads"> & { readonly calls: readonly RestTool[] };
const photoSession = {
  id: "photo_session",
  pickerUri: "https://photos.google.com/integration/picker/auth/photo_session",
};
const rest: readonly RestProfile[] = [
  {
    id: "google-photos-picker",
    app: photos,
    track: "2b",
    hosts: ["photospicker.googleapis.com"],
    scopes: ["photospicker.mediaitems.readonly"],
    writes: ["create_picker_session", "delete_picker_session"],
    calls: [
      [
        "create_picker_session",
        {},
        "POST",
        "https://photospicker.googleapis.com/v1/sessions",
        photoSession,
      ],
      [
        "get_picker_session",
        { sessionId: photoSession.id },
        "GET",
        "https://photospicker.googleapis.com/v1/sessions/photo_session",
        {
          ...photoSession,
          pickerUri: "https://photos.google.com/u/1/integration/picker/auth/photo_session",
          mediaItemsSet: true,
        },
      ],
      [
        "list_picked_media_items",
        { sessionId: photoSession.id, pageToken: "next&x=1" },
        "GET",
        "https://photospicker.googleapis.com/v1/mediaItems?sessionId=photo_session&pageSize=50&pageToken=next%26x%3D1",
        {
          nextPageToken: "next",
          mediaItems: [
            {
              id: "media",
              mediaFile: {
                baseUrl: "https://lh3.googleusercontent.com/ppa/item",
                mimeType: "image/jpeg",
              },
            },
          ],
        },
      ],
      [
        "delete_picker_session",
        { sessionId: photoSession.id },
        "DELETE",
        "https://photospicker.googleapis.com/v1/sessions/photo_session",
        null,
      ],
    ],
  },
  {
    id: "google-search-console-rest",
    app: consoleApp,
    track: "2b",
    hosts: ["www.googleapis.com", "searchconsole.googleapis.com"],
    scopes: ["webmasters.readonly"],
    writes: [],
    calls: [
      ["list_sites", {}, "GET", "https://www.googleapis.com/webmasters/v3/sites"],
      [
        "query_search_analytics",
        { siteUrl: "https://example.com/a/", startDate: "2026-11-01", endDate: "2026-11-30" },
        "POST",
        "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fexample.com%2Fa%2F/searchAnalytics/query",
      ],
      [
        "list_sitemaps",
        { siteUrl: "sc-domain:example.com" },
        "GET",
        "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps",
      ],
      [
        "inspect_url",
        { siteUrl: "sc-domain:example.com", inspectionUrl: "https://example.com/docs" },
        "POST",
        "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
      ],
    ],
  },
  {
    id: "google-analytics-rest",
    app: analytics,
    track: "2b",
    hosts: ["analyticsadmin.googleapis.com", "analyticsdata.googleapis.com"],
    scopes: ["analytics.readonly"],
    writes: [],
    calls: [
      [
        "list_account_summaries",
        { pageToken: "next&x=1" },
        "GET",
        "https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=50&pageToken=next%26x%3D1",
      ],
      [
        "get_property",
        { propertyId: "properties/123" },
        "GET",
        "https://analyticsadmin.googleapis.com/v1beta/properties/123",
      ],
      [
        "run_report",
        {
          propertyId: "123",
          metrics: ["sessions"],
          dimensions: ["country"],
          dateRanges: [{ startDate: "7daysAgo", endDate: "today" }],
        },
        "POST",
        "https://analyticsdata.googleapis.com/v1beta/properties/123:runReport",
      ],
      [
        "run_realtime_report",
        { propertyId: "123", metrics: ["activeUsers"] },
        "POST",
        "https://analyticsdata.googleapis.com/v1beta/properties/123:runRealtimeReport",
      ],
    ],
  },
  {
    id: "google-bigquery-rest",
    app: bigquery,
    track: "2b",
    hosts: ["bigquery.googleapis.com"],
    scopes: ["bigquery"],
    writes: [],
    calls: [
      [
        "list_datasets",
        { projectId: "demo-project" },
        "GET",
        "https://bigquery.googleapis.com/bigquery/v2/projects/demo-project/datasets?maxResults=100",
      ],
      [
        "list_tables",
        { projectId: "demo-project", datasetId: "sales" },
        "GET",
        "https://bigquery.googleapis.com/bigquery/v2/projects/demo-project/datasets/sales/tables?maxResults=100",
      ],
      [
        "get_table",
        { projectId: "demo-project", datasetId: "sales", tableId: "orders" },
        "GET",
        "https://bigquery.googleapis.com/bigquery/v2/projects/demo-project/datasets/sales/tables/orders",
      ],
      [
        "run_readonly_query",
        { projectId: "demo-project", query: "SELECT 1" },
        "POST",
        "https://bigquery.googleapis.com/bigquery/v2/projects/demo-project/queries",
      ],
    ],
  },
  {
    id: "google-youtube-rest",
    app: youtube,
    track: "2b",
    hosts: ["youtube.googleapis.com"],
    scopes: ["youtube.readonly"],
    writes: [],
    calls: [
      [
        "list_my_channels",
        {},
        "GET",
        "https://youtube.googleapis.com/youtube/v3/channels?part=snippet%2CcontentDetails%2Cstatistics&mine=true&maxResults=25",
      ],
      [
        "list_playlists",
        {},
        "GET",
        "https://youtube.googleapis.com/youtube/v3/playlists?part=snippet%2CcontentDetails&mine=true&maxResults=25",
      ],
      [
        "list_playlist_items",
        { playlistId: "PLdemo" },
        "GET",
        "https://youtube.googleapis.com/youtube/v3/playlistItems?part=snippet%2CcontentDetails&playlistId=PLdemo&maxResults=25",
      ],
      [
        "get_videos",
        { videoIds: ["aBc0123DeFg"] },
        "GET",
        "https://youtube.googleapis.com/youtube/v3/videos?part=snippet%2CcontentDetails%2Cstatistics&id=aBc0123DeFg",
      ],
      [
        "search_videos",
        { query: "a & b" },
        "GET",
        "https://youtube.googleapis.com/youtube/v3/search?part=snippet&type=video&q=a+%26+b&maxResults=25",
      ],
    ],
  },
  {
    id: "google-ads-rest",
    app: ads,
    track: "2b",
    hosts: ["googleads.googleapis.com"],
    scopes: ["adwords"],
    writes: [],
    calls: [
      [
        "list_accessible_customers",
        {},
        "GET",
        "https://googleads.googleapis.com/v26/customers:listAccessibleCustomers",
        { resourceNames: ["customers/1234567890"] },
      ],
      [
        "search",
        {
          customerId: "1234567890",
          loginCustomerId: "0987654321",
          query: "SELECT campaign.id FROM campaign LIMIT 5",
        },
        "POST",
        "https://googleads.googleapis.com/v26/customers/1234567890/googleAds:search",
        { results: [{ campaign: { id: "1" } }], totalResultsCount: "1" },
      ],
    ],
  },
];

async function bind(
  app: unknown,
  developerToken?: string,
  googleAccounts = [{ id: accountId, fields: { access_token: token } as JsonObject }],
) {
  const handler = createAppHandler(app);
  const dispatch = async (command: HostRequest, context: HostContext) => {
    const response = await handler(
      new Request("https://fixture.invalid", {
        method: "POST",
        body: JSON.stringify(command),
      }),
      context,
    );
    return response.json();
  };
  const result = await dispatch({ operation: "requirements" }, hostContext({ app: {} }));
  expect(result.ok).toBe(true);
  const { accounts } = Schema.decodeUnknownSync(DeclaredRequirements)(result.value);
  const requirement = accounts.user.google!;
  const legacy = accounts.app.legacyDeveloperToken;
  const account = {
    id: accountId,
    provider: requirement.definition,
    method: "oauth",
    fields: { access_token: token },
  };
  const context = hostContext({
    app:
      legacy === undefined
        ? {}
        : {
            legacyDeveloperToken:
              developerToken === undefined
                ? []
                : [
                    {
                      id: "acc_google_ads_legacy",
                      provider: legacy.definition,
                      method: "token",
                      fields: { developer_token: developerToken },
                    },
                  ],
          },
    user: { google: googleAccounts.map((binding) => ({ ...account, ...binding })) },
  });

  return {
    requirement,
    appRequirements: accounts.app,
    inspect: () => dispatch({ operation: "inspect", detail: "summary" }, context),
    health: () =>
      dispatch(
        { operation: "account-check", requirement: "google" },
        hostContext({ app: {}, user: { google: account } }),
      ),
    call: (
      tool: string,
      input: JsonObject,
      options: Partial<HostContext> = {},
      selected = accountId,
    ) =>
      dispatch(
        { operation: "call", tool, input: { accountId: selected, input } },
        { ...context, ...options },
      ),
  };
}

const approvalFor = (tool: string, input: JsonObject) => ({
  approval: { tool, input: { accountId, input } },
});
const toolKinds = (result: {
  value: { tools: Array<{ name: string; readOnly: boolean; kindConfirmed: boolean }> };
}) =>
  Object.fromEntries(
    result.value.tools.map(({ name, readOnly, kindConfirmed }) => [
      name,
      { readOnly, kindConfirmed },
    ]),
  );

const matrix = [...workspace, ...rest];

const credentials = (tier: string) => ({
  clientId: `synthetic-${tier}-client`,
  clientSecret: `synthetic-${tier}-secret`,
});
const workspaceCredentials = credentials("OPENSTEER_GOOGLE_APPS_MCP");
const [legacyGoogle, ...googleProfiles] = HostedOAuthProviderRegistrySchema.parse([
  { ...legacyOAuth.find(({ provider }) => provider === "google"), ...credentials("legacy") },
  { ...calendarOAuth, ...credentials("calendar") },
  { ...driveOAuth, ...workspaceCredentials },
  { ...gmailOAuth, ...workspaceCredentials },
  ...Object.entries(rolloutOAuth.groups).flatMap(([tier, profiles]) =>
    profiles.map((profile) => ({ ...profile, oauth: rolloutOAuth.oauth, ...credentials(tier) })),
  ),
]);
const { broker } = providerScenario(legacyGoogle!, vi.fn(), [], googleProfiles);
const { pluginProviders } = broker.metadata();
const brokerClients = Object.entries(pluginProviders).map(([provider, configuration]) =>
  Schema.decodeUnknownSync(FirstPartyOAuthClient)({
    id: provider,
    label: "Opensteer",
    server: {
      authorizationUrl: configuration.authorizationUrl,
      tokenUrl: configuration.tokenUrl,
      revocationUrl: configuration.revocationUrl,
    },
    defaultScopes: [],
    allowedScopes: configuration.allowedScopes,
    placement: configuration.placement,
    ...(configuration.requiresExplicitSelection ? { requiresExplicitSelection: true } : {}),
    broker: {
      provider,
      revision: configuration.revision,
      redirectUri: broker.callbackUrl(provider),
    },
  }),
);

function selectBroker(
  { definition }: Awaited<ReturnType<typeof bind>>["requirement"],
  clients = brokerClients,
) {
  const oauth = definition.auth.oauth;
  if (oauth?.type !== "oauth2" || oauth.grant === "client_credentials" || !oauth.authorizationUrl)
    throw new Error("Expected a declared OAuth authorization-code flow");
  const server = Schema.decodeUnknownSync(OAuthTokenServer)({
    issuer: new URL(oauth.authorizationUrl).origin,
    authorization_endpoint: oauth.authorizationUrl,
    token_endpoint: oauth.tokenUrl,
  });
  return selectFirstPartyOAuthClient(
    clients,
    { grant: "authorization_code", server, scopes: oauth.scopes ?? [] },
    definition.hosts ?? [],
    true,
    undefined,
    oauth.managedProvider,
  );
}

test("the deployed Google OAuth registry includes all connectors, Calendar, and legacy Google", () => {
  expect(Object.keys(pluginProviders).sort()).toEqual(
    [
      "google",
      "google-calendar-mcp",
      "google-photos-library",
      ...matrix.map(({ id }) => id),
    ].sort(),
  );
  const calendarHost = pluginProviders["google-calendar-mcp"]?.placement?.hosts[0];
  const attachedWorkspaceHosts = new Set([
    calendarHost,
    ...workspace.flatMap(({ hosts }) => hosts),
  ]);
  expect(attachedWorkspaceHosts.size).toBe(9);
  for (const host of attachedWorkspaceHosts) expect(workspaceMcpServers).toHaveProperty([host!]);
});

test("a preexisting BigQuery OAuth declaration still selects legacy Google", async () => {
  const provider = defineProvider({
    name: "Legacy Google BigQuery",
    hosts: ["bigquery.googleapis.com"],
    auth: {
      oauth: oauth2({
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.googleapis.com/token",
        scopes: [`${authPrefix}bigquery`],
      }),
    },
  });
  const app = defineApp({ user: { accounts: { google: provider.many() } } }, { tools: router({}) });
  const { requirement } = await bind(app);
  expect(requirement.definition.auth.oauth).not.toHaveProperty("managedProvider");
  expect(selectBroker(requirement)?.client.broker?.provider).toBe("google");
});

const restricted = new Set(["gmail.modify", "drive", "drive.readonly", "chat.messages.readonly"]);
for (const profile of matrix) {
  test(`${profile.id} declares its exact OAuth grant without inline credentials`, async () => {
    const { requirement, appRequirements } = await bind(profile.app);
    expect(requirement).toMatchObject({
      cardinality: "many",
      health: true,
      definition: {
        hosts: [...profile.hosts].sort(),
        auth: {
          oauth: {
            type: "oauth2",
            managedProvider: profile.id,
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
            tokenUrl: "https://oauth2.googleapis.com/token",
            tokenEndpointAuthMethod: "client_secret_post",
            scopes: profile.scopes.map((scope) => authPrefix + scope),
            authorizationParams: {
              access_type: "offline",
              prompt: "consent",
              include_granted_scopes: "false",
              ...(profile.id === "google-drive-mcp"
                ? { trigger_onepick: "true", allow_multiple: "true" }
                : {}),
            },
            revocationUrl: "https://oauth2.googleapis.com/revoke",
          },
        },
      },
    });
    expect(Object.keys(requirement.definition.auth)).toEqual(["oauth"]);
    expect(requirement.definition.auth.oauth).not.toHaveProperty("clientId");
    expect(requirement.definition.auth.oauth).not.toHaveProperty("clientSecret");
    expect(Object.keys(appRequirements)).toEqual(
      profile.app === ads ? ["legacyDeveloperToken"] : [],
    );
    if (profile.app === ads)
      expect(appRequirements.legacyDeveloperToken).toMatchObject({
        cardinality: "many",
        definition: {
          hosts: ["googleads.googleapis.com"],
          auth: { token: { type: "secrets" } },
        },
      });
    expect(profile.scopes.some((scope) => restricted.has(scope))).toBe(profile.track === "3");
    for (const path of ["index.ts", "package.json"]) {
      const code = await readFile(new URL(`${profile.id}/${path}`, sourceRoot), "utf8");
      expect(code).not.toMatch(
        /localhost|127\.0\.0\.1|GOCSPX-|\.apps\.googleusercontent\.com|https:\/\/mail\.google\.com\/|gmail\.settings\.basic/iu,
      );
    }
  });

  test(`${profile.id} binds only to its deployed OAuth profile`, async () => {
    const { requirement } = await bind(profile.app);
    const candidate = brokerClients.find(({ broker }) => broker?.provider === profile.id);
    const registration = googleProfiles.find(({ provider }) => provider === profile.id);
    const declared = requirement.definition.auth.oauth;
    const { hosts } = requirement.definition;
    if (
      !candidate ||
      !registration ||
      !hosts ||
      declared?.type !== "oauth2" ||
      declared.grant === "client_credentials"
    )
      throw new Error(`Missing hosted OAuth profile or declaration for ${profile.id}`);

    expect(selectBroker(requirement)).toEqual({ client: candidate, scopes: declared.scopes });
    expect(selectBroker(requirement, [...brokerClients].reverse())?.client).toBe(candidate);
    expect(
      selectBroker(
        requirement,
        brokerClients.filter((client) => client !== candidate),
      ),
    ).toBeUndefined();
    expect(candidate.allowedScopes).toEqual(expect.arrayContaining([...(declared.scopes ?? [])]));
    expect(candidate.placement.hosts).toEqual(expect.arrayContaining([...hosts]));
    expect(declared.authorizationParams).toMatchObject(
      registration.oauth.extraAuthorizeParams ?? {},
    );
    expect(declared.revocationUrl).toBe(registration.oauth.revocation?.url);
    expect(registration.oauth.clientAuth).toBe("body");
    expect(registration.clientId).toBe(
      credentials(
        {
          "2a": "OPENSTEER_GOOGLE_APPS_MCP",
          "2b": "OPENSTEER_GOOGLE_APPS_REST",
          "3": "OPENSTEER_GOOGLE_WORKSPACE_RESTRICTED",
        }[profile.track],
      ).clientId,
    );
    if (profile.track !== "2b")
      for (const host of hosts) expect(workspaceMcpServers).toHaveProperty([host]);
  });
}

const form = {
  mode: "form",
  message: "Allow this Google Workspace action?",
  requestedSchema: {
    type: "object",
    required: ["approval_choice"],
    properties: {
      approval_choice: {
        type: "string",
        enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        enumNames: ["Allow once", "Always allow", "Decline"],
      },
    },
  },
} as const;
const requestState = '{"elicitationId":"fixture","requestBinding":"opaque"}';
const allowOnce = { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } as const;
const denyOnce = { action: "accept", content: { approval_choice: "DENY_ONCE" } } as const;
const messageInput = { to: ["review@example.com"], subject: "Review", body: "Synthetic email" };

type McpMessage = {
  readonly id?: number | string;
  readonly method: string;
  readonly params?: {
    readonly protocolVersion?: string;
    readonly _meta?: JsonObject;
    readonly name?: string;
    readonly arguments?: JsonObject;
    readonly requestState?: string;
    readonly inputResponses?: { readonly approval_choice: ElicitationResponse };
  };
};

function mockMcp(profile: McpProfile, options: { admin?: boolean; status?: number } = {}) {
  const messages: McpMessage[] = [];
  const writes: McpMessage[] = [];
  const peopleHandshake = profile.app === people;
  const tools = [
    ...profile.reads,
    ...profile.writes,
    ...(profile.upstreamOnly ?? []),
    "unknown_live_tool",
  ].map((name) => ({
    name,
    // Deliberately disagree with the wrapper to prove it owns classification.
    annotations: { readOnlyHint: !profile.reads.includes(name) },
    inputSchema:
      name === "send_message" && profile.app === gmail
        ? {
            type: "object",
            properties: {
              to: { type: "array", items: { type: "string" } },
              subject: { type: "string" },
              body: { type: "string" },
            },
          }
        : { type: "object", properties: { fixture: { type: "string" } } },
  }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`https://${profile.hosts[0]}/mcp/v1`);
    expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
    expect(request.headers.get("MCP-Protocol-Version")).toBe(protocolVersion);
    expect(request.headers.get("Accept-Language")).toBe("en-US");
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = (await request.json()) as McpMessage;
    messages.push(message);
    const result = (value: unknown, status = 200) =>
      Response.json({ jsonrpc: "2.0", id: message.id, result: value }, { status });
    expect(request.headers.get("MCP-Method")).toBe(message.method);
    if (message.method === "server/discover") {
      if (peopleHandshake)
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not supported" },
        });
      return result({ supportedVersions: [protocolVersion], capabilities: { tools: {} } });
    }
    if (message.method === "initialize") {
      expect(peopleHandshake).toBe(true);
      expect(message.params?.protocolVersion).toBe(protocolVersion);
      return result({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "StatelessServer", version: "ESF" },
      });
    }
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    expect(message.params?._meta).toMatchObject({
      "io.modelcontextprotocol/protocolVersion": protocolVersion,
      "io.modelcontextprotocol/clientCapabilities": peopleHandshake
        ? {}
        : { elicitation: { form: {} } },
    });
    if (message.method === "tools/list") {
      return result(
        { resultType: "complete", tools, cacheScope: "public", ttlMs: 0 },
        profile.app === gmail ? options.status : 200,
      );
    }
    expect(message.method).toBe("tools/call");
    if (options.admin) {
      return result({
        resultType: "complete",
        isError: true,
        content: [],
        _meta: {
          "google.com/error": { details: [{ reason: "AdminPolicyBlock" }] },
        },
      });
    }
    const params = message.params!;
    if (profile.reads.includes(params.name!)) {
      return result(
        { resultType: "complete", content: [{ type: "text", text: "Read fixture" }] },
        options.status,
      );
    }
    expect(profile.writes).toContain(params.name);
    if (params.requestState === undefined)
      return result({
        resultType: "input_required",
        inputRequests: { approval_choice: { method: "elicitation/create", params: form } },
        requestState,
      });
    expect(params.requestState).toBe(requestState);
    const decision = params.inputResponses?.approval_choice;
    if (decision?.action === "accept" && decision.content?.approval_choice === "ALLOW_ONCE") {
      writes.push(message);
      return result({ resultType: "complete", content: [{ type: "text", text: "Applied" }] });
    }
    return result({
      resultType: "complete",
      isError: true,
      content: [
        { type: "text", text: "Action canceled. The user declined the confirmation request." },
      ],
    });
  });
  return {
    messages,
    writes,
    calls: () => messages.filter(({ method }) => method === "tools/call"),
  };
}

afterEach(() => vi.unstubAllGlobals());

for (const profile of workspace) {
  describe(profile.id, () => {
    test("lists and calls only the qualified tool inventory", async () => {
      const server = mockMcp(profile);
      const app = await bind(profile.app);
      const listed = await app.inspect();
      expect(listed.ok).toBe(true);
      expect(toolKinds(listed)).toEqual(
        Object.fromEntries([
          ...profile.reads.map((name) => [name, { readOnly: true, kindConfirmed: true }]),
          ...(profile.app === drive
            ? [["list_picked_files", { readOnly: true, kindConfirmed: true }]]
            : []),
          ...profile.writes.map((name) => [name, { readOnly: false, kindConfirmed: true }]),
        ]),
      );
      if (profile.app === people) expect(server.messages).toEqual([]);
      else expect(server.messages[0]?.method).toBe("server/discover");
      for (const hidden of ["unknown_live_tool", ...(profile.upstreamOnly ?? [])]) {
        expect(await app.call(hidden, {})).toMatchObject({
          ok: false,
          error: { _tag: "HostToolNotFound" },
        });
      }
      expect(server.calls()).toEqual([]);
      for (const name of profile.reads)
        expect(
          await app.call(
            name,
            profile.app === people ? { query: "Ada", maxResults: 1 } : { fixture: "input" },
          ),
        ).toMatchObject({ ok: true });
      expect(server.calls().map(({ params }) => params?.name)).toEqual(profile.reads);
      if (profile.app === people)
        expect(server.messages.map(({ method }) => method)).toEqual([
          "initialize",
          "notifications/initialized",
          "tools/call",
        ]);
    });

    test("health avoids writes and uses only the applicable read probe", async () => {
      const server = mockMcp(profile);
      expect(await (await bind(profile.app)).health()).toEqual({ ok: true, value: {} });
      if (profile.health === undefined) {
        expect(server.messages.map(({ method }) => method)).toEqual(
          profile.app === gmail ? ["tools/list"] : [],
        );
      } else {
        const [name, args] = profile.health;
        expect(server.calls()).toMatchObject([{ params: { name, arguments: args } }]);
      }
    });

    for (const name of profile.writes) {
      test(`${name} requires exact local approval every time and completes Google's form`, async () => {
        const server = mockMcp(profile);
        const app = await bind(profile.app);
        const input = profile.app === gmail ? messageInput : { fixture: "input" };
        const elicitation = vi.fn(() => Effect.succeed(allowOnce));
        expect(await app.call(name, input, { elicitation })).toMatchObject({
          ok: false,
          error: { _tag: "HostToolApprovalRequired", input: { accountId, input } },
        });
        expect(server.calls()).toHaveLength(0);
        expect(elicitation).not.toHaveBeenCalled();
        expect(
          await app.call(name, input, { ...approvalFor(name, input), elicitation }),
        ).toMatchObject({
          ok: true,
          value: { content: [{ type: "text", text: "Applied" }] },
        });
        expect(elicitation).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            ...form,
            _meta: {
              "opensteer/mcp": expect.objectContaining({
                hostname: profile.hosts[0],
                tool: name,
                arguments: input,
              }),
            },
          }),
          expect.any(AbortSignal),
        );
        expect(server.calls().map(({ params }) => params?.arguments)).toEqual([input, input]);
        expect(server.writes).toHaveLength(1);
        expect(await app.call(name, input)).toMatchObject({
          ok: false,
          error: { _tag: "HostToolApprovalRequired" },
        });
        expect(server.calls()).toHaveLength(2);
      });
    }
  });
}

test("Drive lists only the selected account's Picker IDs without contacting Google", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const fileIds = ["fixture_file_a", "fixture_file_b"];
  const otherAccountId = "acc_google_without_selection";
  const app = await bind(drive, undefined, [
    { id: accountId, fields: { access_token: token, picked_file_ids: fileIds } },
    { id: otherAccountId, fields: { access_token: token } },
  ]);
  expect(app.requirement.definition.auth.oauth).toMatchObject({ plain: ["picked_file_ids"] });
  expect(await app.call("list_picked_files", {})).toEqual({ ok: true, value: { fileIds } });
  expect(await app.call("list_picked_files", {}, {}, otherAccountId)).toMatchObject({
    ok: true,
    value: { fileIds: [] },
  });
  expect(fetch).not.toHaveBeenCalled();
});

test.each([401, 403])("send-only Gmail health handles HTTP %s without sending", async (status) => {
  const profile = workspace.find(({ app }) => app === gmail)!;
  const server = mockMcp(profile, { status });
  expect(await (await bind(gmail)).health()).toMatchObject({
    ok: false,
    error: { _tag: "ProviderError", status },
  });
  expect(server.calls()).toEqual([]);
});

test.each(["UserDeniedAction", "AdminPolicyBlock"] as const)(
  "Google %s stops an already approved action",
  async (reason) => {
    const profile = workspace.find(({ app }) => app === drive)!;
    const admin = reason === "AdminPolicyBlock";
    const server = mockMcp(profile, { admin });
    const input = { fixture: "content" };
    const elicitation = vi.fn(() => Effect.succeed(denyOnce));
    expect(
      await (
        await bind(drive)
      ).call("create_file", input, { ...approvalFor("create_file", input), elicitation }),
    ).toMatchObject({
      ok: true,
      toolError: true,
      value: { isError: true, _meta: { "opensteer/workspace-stop": { reason, retryable: false } } },
    });
    expect(server.writes).toEqual([]);
    expect(server.calls()).toHaveLength(admin ? 1 : 2);
    if (admin) expect(elicitation).not.toHaveBeenCalled();
    else expect(server.calls()[1]?.params?.inputResponses).toEqual({ approval_choice: denyOnce });
  },
);

function mockRest(handle: (request: Request) => Response | Promise<Response>) {
  return vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
      return handle(request);
    }),
  );
}

for (const profile of rest) {
  describe(profile.id, () => {
    test("lists exactly the fixed REST operations", async () => {
      const fetch = vi.fn(() => {
        throw new Error("Inspect must not send requests.");
      });
      vi.stubGlobal("fetch", fetch);
      const result = await (await bind(profile.app)).inspect();
      expect(result.ok).toBe(true);
      expect(toolKinds(result)).toEqual(
        Object.fromEntries(
          profile.calls.map(([name]) => [
            name,
            { readOnly: !profile.writes.includes(name), kindConfirmed: true },
          ]),
        ),
      );
      expect(fetch).not.toHaveBeenCalled();
    });

    for (const [name, input, method, url, response] of profile.calls) {
      test(`${name} sends the expected request to Google`, async () => {
        const requests: Request[] = [];
        mockRest(async (request) => {
          requests.push(request);
          expect(request.method).toBe(method);
          if (name === "run_readonly_query" && requests.length === 1) {
            expect(request.url).toBe(url.replace(/\/queries$/u, "/jobs"));
            expect(await request.json()).toEqual({
              configuration: {
                dryRun: true,
                query: { query: "SELECT 1", useLegacySql: false, maximumBytesBilled: "1073741824" },
              },
            });
            return Response.json({
              statistics: { query: { statementType: "SELECT", totalBytesProcessed: "0" } },
            });
          }
          expect(request.url).toBe(url);
          if (name === "run_readonly_query") {
            const body = await request.json();
            expect(body).toMatchObject({
              query: "SELECT 1",
              useLegacySql: false,
              maximumBytesBilled: "1073741824",
              maxResults: 100,
            });
            expect(body).not.toHaveProperty("dryRun");
          }
          if (name === "search") {
            expect(request.headers.get("login-customer-id")).toBe(input.loginCustomerId);
            expect(await request.json()).toEqual({
              query: input.query,
              searchSettings: { returnTotalResultsCount: true },
            });
          }
          if (name === "run_report")
            expect(await request.json()).toMatchObject({
              metrics: [{ name: "sessions" }],
              dimensions: [{ name: "country" }],
              limit: "100",
              offset: "0",
              dateRanges: input.dateRanges,
            });
          if (name === "query_search_analytics")
            expect(await request.json()).toEqual({
              startDate: input.startDate,
              endDate: input.endDate,
              rowLimit: 100,
              startRow: 0,
            });
          if (name === "inspect_url") expect(await request.json()).toEqual(input);
          return response === null
            ? new Response(null, { status: 204 })
            : Response.json(response ?? {});
        });
        const app = await bind(profile.app);
        const requiresApproval = profile.writes.includes(name);
        if (requiresApproval) {
          expect(await app.call(name, input)).toMatchObject({
            ok: false,
            error: { _tag: "HostToolApprovalRequired", input: { accountId, input } },
          });
          expect(
            await app.call(name, input, approvalFor(name, { sessionId: "different" })),
          ).toMatchObject({
            ok: false,
            error: { _tag: "HostInputInvalid" },
          });
          expect(requests).toHaveLength(0);
        }
        expect(
          await app.call(name, input, requiresApproval ? approvalFor(name, input) : {}),
        ).toMatchObject({
          ok: true,
          ...(response == null ? {} : { value: response }),
        });
        expect(requests).toHaveLength(name === "run_readonly_query" ? 2 : 1);
      });
    }
  });
}

test.each([
  ["SELECT 1; DELETE FROM ds.orders WHERE TRUE", {}],
  ["DELETE FROM ds.orders WHERE TRUE", {}],
  ["CREATE TABLE ds.t AS SELECT 1", {}],
  ["WITH cte AS (SELECT 1) DELETE FROM ds.orders WHERE TRUE", {}],
  ["EXPORT DATA OPTIONS(uri='gs://example/*', format='CSV') AS SELECT 1", {}],
  ["SELECT 1", { maximumBytesBilled: 0 }],
  ["SELECT 1", { maximumBytesBilled: 10_737_418_241 }],
  ["SELECT 1", { maximumBytesBilled: 123.45 }],
  ["SELECT 1", { maxResults: 10_000 }],
  ["SELECT 1", { projectId: "../other" }],
] satisfies Array<[string, JsonObject]>)(
  "BigQuery rejects unsafe SQL or arguments (%s, %j) before making a request",
  async (query, extra) => {
    const fetch = vi.fn(() => {
      throw new Error("Rejected arguments must not leave the app.");
    });
    vi.stubGlobal("fetch", fetch);
    const result = await (
      await bind(bigquery)
    ).call("run_readonly_query", { projectId: "demo-project", query, ...extra });
    expect(result.ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  },
);

test.each([
  { query: { statementType: "EXPORT_DATA", totalBytesProcessed: "0" } },
  { query: { statementType: "SELECT", totalBytesProcessed: "1025" } },
  { query: { totalBytesProcessed: "0" } },
  { query: { statementType: "SELECT" } },
  { query: { statementType: "SELECT", totalBytesProcessed: "-1" } },
  {},
])("BigQuery stops after a failed dry-run guard (%j)", async (statistics) => {
  const calls: unknown[] = [];
  mockRest(async (request) => {
    expect(new URL(request.url).pathname).toBe("/bigquery/v2/projects/demo-project/jobs");
    calls.push(await request.json());
    return Response.json({ statistics });
  });
  const result = await (
    await bind(bigquery)
  ).call("run_readonly_query", {
    projectId: "demo-project",
    query: "SELECT 1",
    maximumBytesBilled: 1024,
  });
  expect(result.ok).toBe(false);
  expect(calls).toEqual([
    {
      configuration: {
        dryRun: true,
        query: { query: "SELECT 1", useLegacySql: false, maximumBytesBilled: "1024" },
      },
    },
  ]);
});

test("BigQuery accepts a single WITH query with quoted separators and retrieves its first result page", async () => {
  const calls: Array<{ path: string; body?: unknown }> = [];
  mockRest(async (request) => {
    const url = new URL(request.url);
    const path = url.pathname + url.search;
    if (request.method === "GET") {
      calls.push({ path });
      return Response.json({ jobComplete: true, rows: [{ f: [{ v: "quoted; value" }] }] });
    }
    const body = await request.json();
    calls.push({ path, body });
    if (path.endsWith("/jobs"))
      return Response.json({
        statistics: { query: { statementType: "SELECT" }, totalBytesProcessed: "1024" },
      });
    return Response.json({
      jobComplete: false,
      jobReference: { projectId: "demo-project", jobId: "job_fixture", location: "EU" },
    });
  });
  const query = "-- comment;\nWITH cte AS (SELECT 'quoted; value' x) SELECT x FROM cte; -- done";
  expect(
    await (
      await bind(bigquery)
    ).call("run_readonly_query", {
      projectId: "demo-project",
      query,
      maximumBytesBilled: 1024,
      maxResults: 20,
      location: "EU",
      useLegacySql: true,
      destinationTable: "ignored",
      createSession: true,
    }),
  ).toMatchObject({
    ok: true,
    value: { jobComplete: true, rows: [{ f: [{ v: "quoted; value" }] }] },
  });
  const path = "/bigquery/v2/projects/demo-project/queries";
  const body = {
    query,
    maximumBytesBilled: "1024",
    maxResults: 20,
    location: "EU",
    useLegacySql: false,
    timeoutMs: 5000,
  };
  expect(calls).toEqual([
    {
      path: "/bigquery/v2/projects/demo-project/jobs",
      body: {
        configuration: {
          dryRun: true,
          query: { query, useLegacySql: false, maximumBytesBilled: "1024" },
        },
        jobReference: { projectId: "demo-project", jobId: expect.any(String), location: "EU" },
      },
    },
    { path, body },
    { path: `${path}/job_fixture?maxResults=20&timeoutMs=5000&location=EU` },
  ]);
});

test("Photos Picker health makes no network request and a session ID cannot change request routing", async () => {
  const fetch = vi.fn(() => {
    throw new Error("No network request expected");
  });
  vi.stubGlobal("fetch", fetch);
  const app = await bind(photos);
  expect(await app.health()).toEqual({ ok: true, value: {} });
  expect((await app.call("get_picker_session", { sessionId: "../mediaItems" })).ok).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  "https://photos.google.com/integration/picker/auth/photo_session",
  "https://photos.google.com/u/1/integration/picker/session/photo_session",
  "https://photos.google.com/opaque-picker-path/photo_session",
])(
  "Photos Picker accepts opaque HTTPS pickerUri paths on photos.google.com (%s)",
  async (pickerUri) => {
    mockRest(() => Response.json({ ...photoSession, pickerUri }));
    const result = await (
      await bind(photos)
    ).call("create_picker_session", {}, approvalFor("create_picker_session", {}));
    expect(result).toEqual({ ok: true, value: { ...photoSession, pickerUri } });
  },
);

test.each([
  "https://lh3.googleusercontent.com/ppa/media",
  "https://lh4.googleusercontent.com/opaque-media-token",
  "https://lh3.ggpht.com/opaque-media-token",
])(
  "Photos Picker accepts opaque HTTPS media baseUrl paths on Google Photos hosts (%s)",
  async (baseUrl) => {
    mockRest(() =>
      Response.json({
        mediaItems: [
          {
            id: "media",
            mediaFile: { baseUrl, mimeType: "image/png" },
          },
        ],
      }),
    );
    const app = await bind(photos);
    expect(await app.call("list_picked_media_items", { sessionId: photoSession.id })).toEqual({
      ok: true,
      value: {
        mediaItems: [{ id: "media", mediaFile: { baseUrl, mimeType: "image/png" } }],
      },
    });
  },
);

test.each([
  "http://photos.google.com/picker/test",
  "https://photos.google.com",
  "https://photos.google.com/",
  "https://photos.google.com.other.invalid/picker/test",
  "https://photos.google.com@other.invalid/picker/test",
  "https://user:password@photos.google.com/integration/picker/auth/test",
  "https://photos.google.com:8443/picker/test",
  "https://photos.google.com/picker/../outside",
  "https://photos.google.com/picker/.\n./outside",
  "https://photos.google.com/picker/%2e%2e/outside",
  "https://photos.google.com/picker/%2e%2e%2foutside",
  "https://photos.google.com\\picker\\test",
])("Photos Picker rejects a pickerUri outside its browser allowlist (%s)", async (pickerUri) => {
  mockRest(() => Response.json({ ...photoSession, pickerUri }));
  const result = await (
    await bind(photos)
  ).call("create_picker_session", {}, approvalFor("create_picker_session", {}));
  expect(result.ok).toBe(false);
});

test.each([
  "http://lh3.googleusercontent.com/ppa/media",
  "https://lh3.googleusercontent.com",
  "https://lh3.googleusercontent.com/",
  "https://evil.googleusercontent.com/ppa/media",
  "https://evil.ggpht.com/ppa/media",
  "https://lh3.googleusercontent.com.other.invalid/ppa/media",
  "https://user:password@lh3.googleusercontent.com/ppa/media",
  "https://lh3.googleusercontent.com:8443/ppa/media",
  "https://lh3.googleusercontent.com/ppa/../outside",
  "https://lh3.googleusercontent.com/ppa/.\n./outside",
  "https://lh3.googleusercontent.com/ppa/%2e%2e/outside",
  "https://lh3.googleusercontent.com/ppa/%2e%2e%2foutside",
  "https://lh3.googleusercontent.com\\ppa\\media",
])("Photos Picker rejects a media baseUrl outside its allowlist (%s)", async (baseUrl) => {
  mockRest(() =>
    Response.json({
      mediaItems: [
        {
          id: "media",
          mediaFile: { baseUrl, mimeType: "image/png" },
        },
      ],
    }),
  );
  const app = await bind(photos);
  expect((await app.call("list_picked_media_items", { sessionId: photoSession.id })).ok).toBe(
    false,
  );
});

test("Photos Picker refuses API redirects", async () => {
  const requests: string[] = [];
  mockRest((request) => {
    requests.push(request.url);
    return Response.redirect("https://other.invalid/", 302);
  });
  const app = await bind(photos);
  expect((await app.call("get_picker_session", { sessionId: photoSession.id })).ok).toBe(false);
  expect(requests).toEqual(["https://photospicker.googleapis.com/v1/sessions/photo_session"]);
});

test("Google Ads validates its customer IDs and page inputs before making a request", async () => {
  const query = "SELECT campaign.id FROM campaign";
  const calls: Request[] = [];
  mockRest((request) => {
    calls.push(request);
    return Response.json({});
  });
  const app = await bind(ads);
  const customerId = "1234567890";
  expect((await app.call("search", { query })).ok).toBe(false);
  expect((await app.call("search", { query, customerId, loginCustomerId: "../1" })).ok).toBe(false);
  for (const pageSize of [0, 1.5, 101])
    expect((await app.call("search", { query, customerId, pageSize })).ok).toBe(false);
  expect((await app.call("search", { query, customerId, pageToken: "invalid" })).ok).toBe(false);
  expect(calls).toHaveLength(0);
  expect(await app.call("search", { query, customerId })).toMatchObject({
    ok: true,
    value: { results: [], totalResultsCount: "0" },
  });
  expect(calls[0]?.headers.has("login-customer-id")).toBe(false);
  expect(calls[0]?.headers.has("developer-token")).toBe(false);
});

test("Google Ads sends the linked legacy token on customer discovery and reports", async () => {
  const calls: Request[] = [];
  mockRest((request) => {
    calls.push(request);
    return Response.json({});
  });
  const app = await bind(ads, "legacy-fixture-token");
  expect(await app.health()).toMatchObject({ ok: true });
  expect((await app.call("list_accessible_customers", {})).ok).toBe(true);
  expect(
    (
      await app.call("search", {
        query: "SELECT campaign.id FROM campaign",
        customerId: "1234567890",
      })
    ).ok,
  ).toBe(true);
  expect(calls.map((request) => request.headers.get("developer-token"))).toEqual([
    null,
    "legacy-fixture-token",
    "legacy-fixture-token",
  ]);
});

test("Google Ads returns all rows across bounded tool pages and forwards Google's page token", async () => {
  const query = "SELECT campaign.id FROM campaign";
  const results = Array.from({ length: 152 }, (_, id) => ({ campaign: { id: String(id) } }));
  const requests: unknown[] = [];
  mockRest(async (request) => {
    const body = await request.json();
    requests.push(body);
    return Response.json(
      body.pageToken === undefined
        ? {
            results: results.slice(0, 151),
            nextPageToken: "provider:next",
            totalResultsCount: "152",
          }
        : { results: results.slice(151), totalResultsCount: "152" },
    );
  });
  const app = await bind(ads);
  const input = { customerId: "1234567890", query };
  const first = await app.call("search", input);
  const second = await app.call("search", {
    ...input,
    pageSize: 100,
    pageToken: first.value.nextPageToken,
  });
  const third = await app.call("search", { ...input, pageToken: second.value.nextPageToken });
  const fourth = await app.call("search", { ...input, pageToken: third.value.nextPageToken });
  expect([first, second, third, fourth].map(({ value }) => value.results.length)).toEqual([
    50, 100, 1, 1,
  ]);
  expect([first, second, third, fourth].flatMap(({ value }) => value.results)).toEqual(results);
  expect(fourth).toEqual({
    ok: true,
    value: { results: results.slice(151), totalResultsCount: "152" },
  });
  const body = { query, searchSettings: { returnTotalResultsCount: true } };
  expect(requests).toEqual([body, body, body, { ...body, pageToken: "provider:next" }]);
});

test("Google Ads stops reading an oversized provider page", async () => {
  const cancel = vi.fn();
  const chunk = new Uint8Array(1024 * 1024);
  mockRest(
    () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel,
        }),
      ),
  );
  const result = await (
    await bind(ads)
  ).call("search", {
    query: "SELECT campaign.id FROM campaign",
    customerId: "1234567890",
  });
  expect(result.ok).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
});

test("catalog exports all 18 independent two-file sources with matching manifests and hashes", async () => {
  const temp = await mkdtemp(join(tmpdir(), "google-catalog-"));
  try {
    const out = join(temp, "all");
    const { entries } = await exportCatalogEntries({ out, track: "all" });
    expect(entries.map(({ id }) => id).sort()).toEqual(matrix.map(({ id }) => id).sort());
    const feed = Schema.decodeUnknownSync(Schema.fromJsonString(CatalogFeed))(
      await readFile(join(out, "index.json"), "utf8"),
    );
    expect(feed.apps).toEqual(entries);
    for (const entry of entries) {
      const bytes = await readFile(join(out, entry.source));
      const hash = createHash("sha256").update(bytes).digest("hex");
      expect(entry.sha256).toBe(hash);
      expect(entry.source).toBe(`apps/${entry.id}/${hash}.json`);
      const source = Schema.decodeUnknownSync(Schema.fromJsonString(CatalogFeedSource))(
        bytes.toString("utf8"),
      );
      expect(source.package).toBe(entry.package);
      expect(
        Object.fromEntries(
          source.files.map((file) => [file.path, "content" in file ? file.content : undefined]),
        ),
      ).toEqual(
        Object.fromEntries(
          await Promise.all(
            ["index.ts", "package.json"].map(async (file) => [
              file,
              await readFile(new URL(`${entry.id}/${file}`, sourceRoot), "utf8"),
            ]),
          ),
        ),
      );
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("catalog exports add one verified track to a baseline and refuse collisions and in-repo targets", async () => {
  const temp = await mkdtemp(join(tmpdir(), "google-catalog-"));
  try {
    const baseIndex = join(temp, "current.json");
    const baseline = {
      id: "google-calendar-mcp",
      package: "@opensteer-plugins/google-calendar-mcp",
      name: "Google Calendar",
      description: "Calendar",
      auth: [{ kind: "oauth2", method: "oauth" }],
      icons: [],
      source: "apps/google-calendar-mcp/calendar.json",
      futureField: "preserved",
    };
    await writeFile(baseIndex, JSON.stringify({ version: 1, apps: [baseline] }));
    for (const track of ["2a", "2b", "3"] as const) {
      const out = join(temp, track);
      const result = await exportCatalogEntries({ out, track, baseIndex });
      expect(result.entries.map(({ id }) => id).sort()).toEqual(
        matrix
          .filter((row) => row.track === track && row.id !== "google-ads-rest")
          .map(({ id }) => id)
          .sort(),
      );
      const index = JSON.parse(await readFile(join(out, "index.json"), "utf8"));
      expect(index.apps).toEqual([baseline, ...result.entries]);
      await expect(exportCatalogEntries({ out, track })).rejects.toThrow("already exists");
    }
    await expect(
      exportCatalogEntries({
        out: join(temp, "duplicate"),
        track: "2b",
        baseIndex: join(temp, "2b/index.json"),
      }),
    ).rejects.toThrow("Duplicate catalog ID");
    await mkdir(join(temp, "directory"));
    const linked = join(temp, "directory/repo");
    await symlink(new URL("../", import.meta.url).pathname, linked);
    await expect(
      exportCatalogEntries({ out: join(linked, "google-staging"), track: "2b" }),
    ).rejects.toThrow("outside");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
