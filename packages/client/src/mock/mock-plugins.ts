import { integrationMark } from "../integrations/bundled-icons.js";
import {
  allTools,
  AppHostedDeploymentIdSchema,
  companyNotAllowedReason,
  limitedTools,
  RunnerIdSchema,
  type AccessDecision,
  type AccessRule,
  type AppAccessView,
  type AppHostedView,
  type DeviceId,
  type MacPluginPermission,
  type ThreadId,
  type ToolScope,
} from "@opensteer/core";
import {
  accessTargetKey,
  hostApi,
  pluginDetailPageMax,
  pluginDetailPreview,
  pluginMark,
  pluginsInstalledPageMax,
  pluginRunsMax,
  pluginScheduleApprovalsPageMax,
  rpcSuccess,
  type AccessChange,
  type AccessPluginSourceView,
  type AccessPluginView,
  type ConnectedAccountView,
  type DeviceChoice,
  type HostApiCommand,
  type HostApiCommandOutput,
  type HostApiHandlers,
  type InstalledPluginView,
  type PluginAccountReviewView,
  type PluginCatalogEntryView,
  type PluginChange,
  type PluginCommand,
  type PluginCommandResult,
  type PluginConsentView,
  type PluginEngineStateView,
  type PluginInstallationView,
  type PluginOriginView,
  type PluginRequirementTarget,
  type PluginScheduledRunView,
  type PluginSignInView,
  type PluginServerSecretView,
  type PluginServerView,
  type PluginSummaryView,
  type PluginWebhookSetupView,
  type PluginWorkflowRunView,
  type PluginsInstalledFilter,
  type GivenByCompany,
} from "@opensteer/protocol";
import type { ChannelComputer } from "@opensteer/channel-core";
import { IntegrationAuthorizationAttemptIdSchema } from "@opensteer/integration-core";
import { prepareAppHtml } from "@opensteer/shared/appFrame";
import { MockElsewhere, mockElsewherePlugin, mockElsewherePluginId } from "./mock-phone-layout.js";
import { z } from "zod";
import { HostClientRequestError } from "../host/client.js";
import {
  homeSuggestionsKey,
  parseHomeSuggestions,
  type HomeSuggestion,
} from "../host/home-suggestions.js";
import type { MockHostClientOptions } from "./mock-host-client.js";
import { pluginSourceTarget, underWholePlugin } from "../access/plugins.js";
import { mockMacBookDeviceId, mockMainDeviceId } from "./mock-device-ids.js";
import {
  mockConnectPlugins,
  mockSignInOf,
  mockTakesKey,
  type MockSignIn,
} from "./mock-plugin-sign-ins.js";
import { MockProgrammableApps } from "./mock-programmable-apps.js";
import type { PluginOAuthMethods, PluginOAuthStatus } from "../plugins/sign-in.js";
import { pluginWorkflowRunLive } from "../plugins/runs.js";
import { pluginPermissionsOff } from "../plugins/view.js";
import { mockPluginScenarios, type MockPluginScenario } from "./scenes.js";

export type MockSignInCommand = Extract<
  HostApiCommand,
  { type: `plugin.authorization.${string}` | `plugin.oauthApp.${string}` }
>;
type MockSignInResult = Extract<HostApiCommandOutput, { type: MockSignInCommand["type"] }>;
export function isMockSignInCommand(command: HostApiCommand): command is MockSignInCommand {
  return (
    command.type.startsWith("plugin.authorization.") || command.type.startsWith("plugin.oauthApp.")
  );
}

/**
 * The plugin side of the mock Host: a catalog of a few hundred entries for
 * paging and search, installed plugins in every state a person can meet, and
 * schedules, versions, workflows and webhooks to act on. `?mock-plugins=` picks
 * `empty`, `unavailable`, `unsupported` (the sandbox can't run on this
 * computer's macOS), `error`, `local-only` (no public address for webhooks) or
 * `many` (more installed plugins than one page).
 */
export { mockPluginScenarios, type MockPluginScenario };

const digest = (seed: string) =>
  Array.from({ length: 64 }, (_, index) =>
    ((seed.charCodeAt(index % seed.length) + index * 7) % 16).toString(16),
  ).join("");

const catalogCategories = [
  ["Engineering", ["Linear", "GitHub", "GitLab", "Sentry", "Vercel", "Supabase", "Cloudflare"]],
  [
    "Productivity",
    [
      "Notion",
      "Todoist",
      "Asana",
      "Trello",
      "ClickUp",
      "Airtable",
      "Coda",
      "Miro",
      "Calendly",
      "Cal.com",
      "Toggl",
      "Harvest",
      "Evernote",
      "Obsidian Sync",
      "Raindrop",
      "Readwise",
      "Things",
      "TickTick",
      "Basecamp",
      "Monday",
    ],
  ],
  [
    "Communication",
    [
      "Slack",
      "Discord",
      "Resend",
      "Postmark",
      "SendGrid",
      "Mailgun",
      "Twilio",
      "Vonage",
      "Intercom",
      "Front",
      "Zendesk",
      "Help Scout",
      "Crisp",
      "Loom",
      "Zoom",
      "Whereby",
      "Telegram Bot",
      "Matrix",
      "Mattermost",
      "Pushover",
    ],
  ],
  [
    "Finance",
    [
      "Stripe",
      "Paddle",
      "Lemon Squeezy",
      "Mercury",
      "Brex",
      "Ramp",
      "QuickBooks",
      "Xero",
      "Wise",
      "Plaid",
      "Chargebee",
      "Recurly",
      "FreshBooks",
      "Wave",
      "Expensify",
      "Bill.com",
      "Gusto",
      "Rippling",
      "Deel",
      "Pilot",
    ],
  ],
  [
    "Marketing",
    [
      "HubSpot",
      "Mailchimp",
      "ConvertKit",
      "Beehiiv",
      "Buttondown",
      "Ghost",
      "Webflow",
      "Framer",
      "Plausible",
      "Fathom",
      "PostHog",
      "Mixpanel",
      "Amplitude",
      "Segment",
      "Customer.io",
      "Klaviyo",
      "Buffer",
      "Typefully",
      "Hootsuite",
      "Later",
    ],
  ],
  [
    "Data",
    [
      "Snowflake",
      "BigQuery",
      "Redshift",
      "ClickHouse",
      "MotherDuck",
      "Metabase",
      "Hex",
      "Mode",
      "dbt Cloud",
      "Fivetran",
      "Airbyte",
      "Census",
      "Hightouch",
      "Pinecone",
      "Weaviate",
      "Qdrant",
      "Algolia",
      "Typesense",
      "Elastic",
      "OpenSearch",
    ],
  ],
  [
    "Media",
    [
      "TMDB",
      "Spotify",
      "YouTube",
      "Vimeo",
      "Mux",
      "Cloudinary",
      "Unsplash",
      "Pexels",
      "Figma",
      "Canva",
      "Dribbble",
      "Behance",
      "SoundCloud",
      "Bandcamp",
      "Last.fm",
      "Letterboxd",
      "Goodreads",
      "Pocket Casts",
      "Podchaser",
      "Giphy",
    ],
  ],
] as const;
const verbs = ["Read", "Search", "Create", "Update", "Sync"] as const;

/** Mock icons, served by ref as a Host serves them: small WebP tiles in a few hues. */
const mockIconTiles = [
  "UklGRj4BAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4IMAAAACQBgCdASoYABgAPpU8l0glo6IhN/VYALASiWwAnTKEeZir+D/AC349MA3jj9nQGWhMVBIcU8IvcM5nIB4AAP7K4W9tNY9RNwwX5yps2h0Kn2feS4J3gBexSnNVgNuS54IhHl/47THaPWEvvk912ThpvfdyXforNljgDmkUgyW5/5gi11XF2Q03iRhaU/gY/kDRSBFZlTcvtj+l9wXzFzOyyWHXWyd96WD/nfHWeLnP1d+64f3N3L/6sM9zf35AAAA=",
  "UklGRjYBAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4ILgAAACwBQCdASoYABgAPpE8lkglo6IhN/VYALASCWwAnTKEeZiByALfj3ED2AN4pAOIl8zy7J5uQsAA9wbKC//KT1U60gTsVd99ea711rX6TYkpCz7fXF//bjbSgEhF7eerzl7zKfyNMXAkW+Vsuu8RKldRCy4/tpwyoA5h/dmUn1o7XZI6zAMoYN42mGlAxwiiX/LKNURRlaf0ml3SeR0Ef+Dduf8egTf15M/a48ICHQW2LMi9Seo7mgAA",
  "UklGRjABAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4ILIAAABQBgCdASoYABgAPpE8l0glo6IhN/VYALASCWwAnTKEeZjSd8fAC349MA3j0BkIUVRLIyMy3d9ZzR7IQAD9zEGkbdJSfNh7Y9CKaBwMqfys7LBv/+GmSClAJDL6GudR2H68fRqOL6eWFO8HyYZQ1qCe1mVEELOecI/Q/hT/EDKHY6G7e9yWtVNxj8gagxOk0I/SaYyQ0Pj638G1G/49J6G/Xvf38zvByLuxzcSV3YEkAAAA",
  "UklGRg4BAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4IJAAAABwBQCdASoYABgAPpU8l0glo6IhN/VYALASiWwAdwUwRx1eAG8HgMe4zFETYtS4EdvsuOYAAPxFldSzPKMbCK3x6xFjQfB/IOyuLmv29Of//GIAGS5YI/z5/MLYDu7BoEINlByYg/k1FreaGoA82UIqAEXVE/yWgDrypv1c92XESf4jW/4NsZ/2KK/ob9kAAAA=",
  "UklGRj4BAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4IMAAAABwBgCdASoYABgAPpU8l0glo6IhN/VYALASiWwAnTKEeZiByALfM3ED2AOjC9TwBH/gwytOHZpj+jVa3YAA/RwNia6HBLQK8LSN3iR/A0kaK64yk3i3m+aor92FJyoOPsxblUwf8rLdoS/FuR/dC2sKe1CH5ryrL7OkfLu4vg/IiSqiX6zBs8UsYuEP6pAxqHGU3oQjYciKE3u0GbhznAL1H3HpNnzJt5mC+smo+nlnDfigu/eWm8RVE4fDeQ+AYAA=",
  "UklGRi4BAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4ILAAAACQBQCdASoYABgAPpU6mEgloyKhN/VYALASiWwAnTKDumggBvB4DIQoqkL3Y5rWD8UHU8qVwAD+6Lba7pJhUqYcuFx67Ho5P90uKUil/jZMDUh0VH8Og9JTyk/+JgY4x2lafvK/dwMqUIMoou2QVCzA3Htle98NHidUUm+GsY2XTaUJtkj+a2V4v+DL7RP8GgQOP68in3+vFPgGhQfp0mfyb1//5m3f1N/r733NbIAAAA==",
  "UklGRkYBAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4IMgAAABQBwCdASoYABgAPpU8l0glo6IhN/VYALASiWwAnTKEcDCCuLiC3iAt8zcAPYA57P2FPT/AadXy60WZ5PqRSFoyuIoAAP4NGSjl8vQfCd5pbGw0aqQnYxca5wG20lUjCt7/XvsiBFJcyzVPhn+//wY7j46+IHStx1WXHtKQKkEwAB0Y6Jwc70EeRf8F25i/Ok/q3G8p0C8Bj+uySdC2pj5XKB4BZtm16Zby3WH4aSvo0/q8SziFbpX5zb/8pt4Zfz8+/5oErsegAA==",
  "UklGRigBAABXRUJQVlA4WAoAAAAQAAAAFwAAFwAAQUxQSFgAAAARYBvJdpPLpea8RCM2IqRVUA9484lII2IC+FS7unlYW31TlfVlSRfVsr5eEqDLKjgr8KuohU6mhUFm+DOdTAtOxoAuEpMC8vJuCZzT/GYKXCvbjw87o/gUVlA4IKoAAADwBQCdASoYABgAPpU8l0glo6IhN/VYALASiWwAnTKEeZfwWG3pgG8UgMhCiqAgo0RLefkTwvWoAAD+nInJZe5QaOq92SZ8sW6DQDO/6Sb84PhawEhYDM/9/+JgY4x3j5+iHu456r4entQkXk1qW60ywWQj7Gapn8qruV0ELCs3sj5WxmXcbLwaRrmdh9YBkRquKnbOJz+da4RhPk/aVf6m9p/+aEfU3+vwAA==",
];
const mockIconImages = new Map<string, string>();
const mockIconRefs = new Map<string, string>();
function mockIconRef(name: string): string {
  const known = mockIconRefs.get(name);
  if (known) return known;
  const ref = `mock${String(mockIconRefs.size).padStart(39, "0")}`;
  const tile = [...name].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 9_973, 0);
  mockIconRefs.set(name, ref);
  mockIconImages.set(ref, `data:image/webp;base64,${mockIconTiles[tile % mockIconTiles.length]!}`);
  return ref;
}

/** One with a mark the app draws itself needs no image. */
const mockIconFor = (id: string, name: string) => (integrationMark(id) ? null : mockIconRef(name));

/** Plugins of our own, as the catalog lists them (`plugins/<name>/package.json`). */
const ownPlugins = [
  ["google-calendar", "Find and manage events using the official Google Calendar MCP server."],
  ["google-docs", "Read and update Google Docs by document ID."],
  [
    "google-drive-read",
    "Read files and shared drives through the official Google Drive MCP server.",
  ],
  ["google-sheets", "Read and update Google Sheets by spreadsheet ID."],
  ["google-slides", "Read and update Google Slides by presentation ID."],
  ["google-tasks", "List and manage Google Tasks."],
  ["gmail-inbox", "Read, organize, and send Gmail using the official Gmail MCP server."],
  [
    "google-photos-picker",
    "Create a Google Photos Picker session and list the photos and videos the user selects.",
  ],
  ["dropbox-files", "Find existing Dropbox files and read selected text files."],
  ["zoom-meetings", "List, schedule, and update your Zoom meetings."],
] as const;

/** The Mac apps in the catalog: what each asks macOS for, and its tools as its document lists them. */
const macPlugins: Readonly<
  Record<
    string,
    {
      readonly name: string;
      readonly description: string;
      readonly permissions: readonly MacPluginPermission[];
      readonly read: readonly string[];
      readonly write: readonly string[];
    }
  >
> = {
  "apple-messages": {
    name: "Messages",
    description: "Search and read your messages, and send them as you.",
    permissions: ["full-disk-access", "contacts", "automation"],
    read: ["Search messages", "Export attachments"],
    write: ["Send message"],
  },
  "apple-calendar": {
    name: "Calendar",
    description: "Read your calendars, and add, change or delete events.",
    permissions: ["calendars"],
    read: ["List calendars", "List events"],
    write: ["Create event", "Update event", "Delete event"],
  },
  "apple-contacts": {
    name: "Contacts",
    description: "Find people and how to reach them.",
    permissions: ["contacts"],
    read: ["Search contacts"],
    write: [],
  },
  "apple-reminders": {
    name: "Reminders",
    description: "Read your lists, and add, change or finish reminders.",
    permissions: ["reminders"],
    read: ["List reminders"],
    write: ["Create reminder", "Update reminder", "Delete reminder"],
  },
};
const toolName = (title: string) => title.toLowerCase().replaceAll(" ", "_");

function buildCatalog(): PluginCatalogEntryView[] {
  const entries: PluginCatalogEntryView[] = Object.entries(macPlugins).map(([id, app]) => ({
    id,
    name: app.name,
    description: app.description,
    iconRef: mockIconFor(id, app.name),
    auth: [],
    runsOn: {
      platforms: ["macos"],
      minimumOS: "15.0",
      permissions: [...app.permissions],
      downloadBytes: 11_800_000,
    },
    pluginId: null,
  }));
  for (const [id, description] of ownPlugins) {
    const name = id
      .split("-")
      .map((word) => word.replace(/^./u, (first) => first.toUpperCase()))
      .join(" ");
    entries.push({
      id,
      name,
      description,
      iconRef: mockIconFor(id, name),
      runsOn: null,
      pluginId: null,
      auth: [{ method: "oauth", kind: "oauth2", label: "Sign in" }],
    });
  }
  for (const [category, names] of catalogCategories)
    for (const name of names) {
      const id = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-");
      entries.push({
        id,
        name,
        description: `${category} tools for ${name}.`,
        iconRef: mockIconFor(id, name),
        runsOn: null,
        pluginId: null,
        auth: [
          { method: "apiKey", kind: "secrets", label: "API key" },
          ...(name.length % 3 === 0
            ? []
            : [{ method: "oauth", kind: "oauth2" as const, label: "Sign in" }]),
        ],
      });
    }
  // Long-tail wrappers so paging reaches a few hundred entries.
  for (let index = 0; index < 160; index += 1) {
    const names = catalogCategories[index % catalogCategories.length]![1];
    const base = names[index % names.length]!;
    const verb = verbs[index % verbs.length]!;
    entries.push({
      id: `${base.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-${verb.toLowerCase()}-${index}`,
      name: `${base} ${verb} ${Math.floor(index / 35) + 1}`,
      description: `A focused ${verb.toLowerCase()} toolkit for ${base}.`,
      iconRef: null,
      runsOn: null,
      pluginId: null,
      auth: [{ method: "apiKey", kind: "secrets", label: "API key" }],
    });
  }
  return entries;
}

export interface MockRequirement {
  readonly name: string;
  readonly scope: "app" | "user";
  readonly provider: string;
  readonly providerName: string;
  readonly sites: readonly string[];
  readonly credential: "sealed" | "value";
  readonly cardinality: "one" | "many";
}
/** A plugin on one computer. The Home adds the computer's name and whether it is there now. */
type MockInstallation = Pick<
  PluginInstallationView,
  "deviceId" | "state" | "desiredState" | "lastError"
> &
  Partial<Pick<PluginInstallationView, "permissions" | "channel" | "version" | "refusal">>;
interface MockPluginServer {
  kind: PluginServerView["kind"];
  app?: PluginServerView["app"];
  platforms?: PluginServerView["platforms"];
  installations: MockInstallation[];
  secrets: PluginServerSecretView[];
  secretsByDevice?: Record<string, PluginServerSecretView[]>;
}
type MockPluginReadKey =
  | "plugins.call"
  | "plugins.page.view"
  | "plugins.installed.list"
  | "plugins.installed.page"
  | "plugins.hosted.logs"
  | "plugins.server.secrets.list"
  | "plugins.get"
  | "plugins.skills.list"
  | "plugins.versions.list"
  | "plugins.catalog.list"
  | "plugins.icons.get"
  | "plugins.catalog.get"
  | "plugins.accounts.list"
  | "plugins.account.review"
  | "plugins.schedule.runs"
  | "plugins.workflow.runs"
  | "plugins.webhook.setup.get";

export interface MockPlugin {
  id: string;
  name: string;
  description?: string;
  origin: PluginOriginView;
  /** Null for a plugin the catalog does not update. */
  update?: PluginSummaryView["update"];
  activeVersion: string | null;
  /** `asks` counts how often what it asks of its account changed up to that version. */
  versions: { id: string; createdAt: string; author: "catalog" | "agent"; asks?: number }[];
  /** What agents may do with it, everywhere it has no rule of its own. */
  rule?: AccessRule;
  /** The rules of the places it works, by `accessTargetKey`. */
  rules?: Record<string, { own: AccessDecision | null; tools: ToolScope }>;
  /** What `access.set` checks a change of it against. */
  revision?: number;
  requirements: MockRequirement[];
  /** Account ids by requirement name, each agreed to for what a version asked (`asks`). */
  links: { requirement: string; account: string; asks?: number }[];
  tools: { name: string; description: string; readOnly: boolean }[];
  skills: { name: string; description: string }[];
  schedules: InstalledPluginView["schedules"];
  workflows: InstalledPluginView["workflows"];
  webhooks: InstalledPluginView["webhooks"];
  hasPage: boolean;
  /** False for page/server-only plugins that live outside the sandbox engine. */
  sandbox?: boolean;
  taskId?: ThreadId | null;
  server?: MockPluginServer | null;
  share?: AppAccessView | null;
  hosted?: AppHostedView | null;
  updatedAt?: string;
  importWarnings?: string[];
  apiKeyOnly?: true;
}

/** A plugin with one version an agent wrote and nothing else, but for what `fields` says. */
export function mockPlugin(
  fields: Partial<MockPlugin> & Pick<MockPlugin, "id" | "name">,
): MockPlugin {
  const version = `ver_${fields.id.replace(/^(plg|app)_/u, "")}_1`;
  return {
    origin: { kind: "agent" },
    activeVersion: version,
    versions: [{ id: version, createdAt: "2026-11-01T08:00:00.000Z", author: "agent" }],
    requirements: [],
    links: [],
    tools: [],
    skills: [],
    schedules: [],
    workflows: [],
    webhooks: [],
    hasPage: false,
    ...fields,
  };
}

/** Whether it can be on several computers at once, as the Home decides it. */
function onManyComputers({ sandbox, server }: Pick<MockPlugin, "sandbox" | "server">): boolean {
  return sandbox === false && server?.kind !== "start";
}

/** A Mac app from the catalog on some Macs, as the Home installs it. */
export function mockMacPlugin(
  catalogId: string,
  installations: readonly MockInstallation[],
): MockPlugin {
  const app = macPlugins[catalogId]!;
  const version = `ver_${catalogId}_1`;
  return mockPlugin({
    id: `plg_${catalogId.replaceAll("-", "_")}`,
    name: app.name,
    description: app.description,
    origin: { kind: "catalog", catalogId },
    update: "current",
    activeVersion: version,
    versions: [{ id: version, createdAt: "2026-11-14T08:00:00.000Z", author: "catalog" }],
    tools: [...app.read, ...app.write].map((title) => ({
      name: toolName(title),
      description: `${title}.`,
      readOnly: app.read.includes(title),
    })),
    sandbox: false,
    server: {
      kind: "app",
      app: {
        bundleId: `com.opensteer.plugin.${catalogId}`,
        name: `Opensteer ${app.name}`,
      },
      platforms: ["macos"],
      installations: [...installations],
      secrets: [],
    },
  });
}

/** A Mac app on one Mac, with what macOS said of each permission it asks for. */
function onMac(
  catalogId: string,
  deviceId: DeviceId,
  state: PluginInstallationView["permissions"][number]["state"],
  channel: string | null = null,
): MockInstallation {
  return {
    deviceId,
    state: "running",
    desiredState: "running",
    lastError: null,
    permissions: macPlugins[catalogId]!.permissions.map((permission) => ({ permission, state })),
    channel,
  };
}

const withPermissions = (
  row: MockInstallation,
  state: PluginInstallationView["permissions"][number]["state"],
): MockInstallation => ({
  ...row,
  permissions: (row.permissions ?? []).map((entry) => ({ ...entry, state })),
});

/** The version it was last put on, by its number; 0 while none has built. */
const chosenVersionOf = ({ activeVersion, versions }: MockPlugin) =>
  [...newestFirst(versions)].reverse().findIndex(({ id }) => id === activeVersion) + 1;

/** What the version in use asks for, as the count of its changes. */
const asksOf = ({ activeVersion, versions }: MockPlugin) =>
  versions.find(({ id }) => id === activeVersion)?.asks ?? 0;
/** Whether an account was linked to a version that asked for something else. */
const isStale = (plugin: MockPlugin, link: MockPlugin["links"][number]) =>
  (link.asks ?? 0) !== asksOf(plugin);

function consentOf(plugin: MockPlugin, requirement: MockRequirement): PluginConsentView {
  return {
    digest: digest(
      `${plugin.id}:${requirement.name}:${requirement.sites.join(",")}:${asksOf(plugin)}`,
    ),
    sites: [...requirement.sites],
    credential: requirement.credential,
  };
}

const linearTools = [
  ["list_issues", "List issues by team, state, assignee or label.", true],
  ["get_issue", "Read one issue with its comments and history.", true],
  ["search_issues", "Search issue titles and descriptions.", true],
  ["create_issue", "Create an issue in a team.", false],
  ["update_issue", "Change an issue's state, assignee, priority or labels.", false],
  ["comment_on_issue", "Add a comment to an issue.", false],
  ["list_projects", "List projects and their progress.", true],
  ["list_cycles", "List a team's cycles.", true],
  ["list_labels", "List the labels a team uses.", true],
  ["create_label", "Add a label to a team.", false],
  ["list_users", "List people in the workspace.", true],
  ["archive_issue", "Archive an issue.", false],
  ["link_pull_request", "Attach a pull request to an issue.", false],
  ["list_comments", "Read an issue's comments.", true],
] as const;

/** Agent-written helpers, enough that the installed list pages. */
function manyPlugins(): MockPlugin[] {
  return Array.from({ length: 120 }, (_, index) => {
    const n = String(index + 1).padStart(3, "0");
    return mockPlugin({
      id: `plg_helper_${n}`,
      name: `Helper ${n}`,
      tools: [{ name: "run", description: "Run the helper.", readOnly: false }],
    });
  });
}

/** Mock cursors are offsets, refused for any other listing as the Host refuses them. */
function mockPage<T>(items: readonly T[], scope: string, cursor: string | undefined, max: number) {
  let offset = 0;
  if (cursor) {
    const [from, at] = cursor.split("@");
    offset = Number(at);
    if (from !== scope || !Number.isInteger(offset) || offset < 0)
      throw refusal("bad_request", "This list changed. Open it again.", "plugin-cursor-stale");
  }
  const page = items.slice(offset, offset + max);
  const next = offset + page.length;
  return { items: page, cursor: next < items.length ? `${scope}@${next}` : null };
}
const byName = <T extends { readonly name: string }>(items: readonly T[]) =>
  [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
const newestFirst = <T extends { readonly createdAt: string | null; readonly id: string }>(
  items: readonly T[],
) =>
  [...items].sort(
    (a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.id.localeCompare(a.id),
  );

/** A program an agent wrote, which runs on the main computer. */
export const mockNotesPluginId = "plg_notes_search";

function seedPlugins(): MockPlugin[] {
  const linearReq: MockRequirement = {
    name: "linear",
    scope: "app",
    provider: "linear",
    providerName: "Linear",
    sites: ["https://api.linear.app"],
    credential: "sealed",
    cardinality: "one",
  };
  return [
    {
      id: "plg_linear",
      name: "Linear",
      description: "Read and change your team’s issues and projects.",
      origin: { kind: "catalog", catalogId: "linear" },
      update: "current",
      activeVersion: "ver_linear_3",
      versions: [
        { id: "ver_linear_3", createdAt: "2026-11-12T10:00:00.000Z", author: "catalog" },
        { id: "ver_linear_2", createdAt: "2026-11-02T09:00:00.000Z", author: "agent" },
        { id: "ver_linear_1", createdAt: "2026-10-20T15:30:00.000Z", author: "catalog" },
      ],
      requirements: [linearReq],
      links: [{ requirement: "linear", account: "acc_linear_work" }],
      tools: linearTools.map(([name, description, readOnly]) => ({ name, description, readOnly })),
      skills: [
        { name: "triage", description: "How to triage new issues the way this team does." },
        { name: "weekly-report", description: "Write the Friday report from closed issues." },
      ],
      schedules: [
        {
          name: "Sync assigned issues",
          tool: "list_issues",
          timing: { kind: "interval", milliseconds: 15 * 60_000 },
          settings: {
            id: "sch_linear_sync",
            enabled: true,
            nextAt: "2026-11-16T21:15:00.000Z",
            running: false,
            accountRequired: null,
          },
        },
        {
          name: "Close stale issues",
          tool: "update_issue",
          timing: { kind: "cron", expression: "0 9 * * 1", timezone: "Europe/London" },
          settings: {
            id: "sch_linear_stale",
            enabled: true,
            nextAt: "2026-11-17T09:00:00.000Z",
            running: false,
            accountRequired: null,
          },
        },
      ],
      workflows: [
        {
          name: "Import backlog",
          description: "Copies a CSV backlog into Linear issues, one step per row.",
          inputSchema: {
            type: "object",
            properties: { team: { type: "string", title: "Team key" } },
            required: ["team"],
          },
        },
      ],
      webhooks: [
        {
          id: "whk_linear_issues",
          name: "Issue changes",
          status: "active",
          failure: null,
          account: "acc_linear_work",
          createdAt: "2026-11-02T09:05:00.000Z",
        },
        {
          id: "whk_linear_projects",
          name: "Project updates",
          status: "setup-required",
          failure: null,
          account: "acc_linear_work",
          createdAt: "2026-11-16T18:00:00.000Z",
        },
      ],
      hasPage: true,
    },
    {
      id: "plg_github",
      name: "GitHub",
      description: "Read repositories, issues and pull requests, and change them.",
      origin: { kind: "catalog", catalogId: "github" },
      update: "current",
      activeVersion: "ver_github_1",
      versions: [{ id: "ver_github_1", createdAt: "2026-11-14T08:00:00.000Z", author: "catalog" }],
      requirements: [
        {
          name: "github",
          scope: "app",
          provider: "github",
          providerName: "GitHub",
          sites: ["https://api.github.com", "https://uploads.github.com"],
          credential: "sealed",
          cardinality: "one",
        },
      ],
      links: [],
      tools: [],
      skills: [],
      schedules: [],
      workflows: null,
      webhooks: [],
      hasPage: false,
    },
    {
      id: "plg_stripe",
      name: "Stripe",
      description: "Look up payments and customers, and refund a payment.",
      origin: { kind: "catalog", catalogId: "stripe" },
      update: "sign-in",
      activeVersion: "ver_stripe_1",
      versions: [{ id: "ver_stripe_1", createdAt: "2026-11-10T08:00:00.000Z", author: "catalog" }],
      requirements: [
        {
          name: "stripe",
          scope: "app",
          provider: "stripe",
          providerName: "Stripe",
          sites: ["https://api.stripe.com"],
          credential: "sealed",
          cardinality: "one",
        },
      ],
      links: [{ requirement: "stripe", account: "acc_stripe_live" }],
      tools: [
        { name: "list_payments", description: "List recent payments.", readOnly: true },
        { name: "get_customer", description: "Read a customer.", readOnly: true },
        { name: "refund_payment", description: "Refund a payment.", readOnly: false },
      ],
      skills: [],
      schedules: [],
      workflows: [],
      webhooks: [
        {
          id: "whk_stripe_payments",
          name: "Payment events",
          status: "setup-required",
          failure: null,
          account: "acc_stripe_live",
          createdAt: "2026-11-16T19:30:00.000Z",
        },
      ],
      hasPage: false,
    },
    {
      id: "plg_weather",
      name: "Weather notes",
      rule: { decision: "refuse", tools: allTools },
      description: "Today’s forecast for a city.",
      origin: { kind: "agent" },
      activeVersion: "ver_weather_64",
      // An agent iterating on its own plugin: more versions than one page.
      versions: Array.from({ length: 64 }, (_, index) => ({
        id: `ver_weather_${64 - index}`,
        createdAt: new Date(Date.UTC(2026, 10, 15, 19) - index * 20 * 60_000).toISOString(),
        author: "agent" as const,
      })),
      requirements: [],
      links: [],
      tools: [{ name: "forecast", description: "Today's forecast for a city.", readOnly: true }],
      skills: [],
      schedules: [],
      workflows: [],
      webhooks: [],
      hasPage: false,
    },
    {
      id: "plg_invoices",
      name: "Invoice parser",
      origin: { kind: "agent" },
      activeVersion: null,
      versions: [],
      requirements: [],
      links: [],
      tools: [],
      skills: [],
      schedules: [],
      workflows: null,
      webhooks: [],
      hasPage: false,
    },
    {
      id: "plg_resend",
      name: "Resend",
      description: "Send email from your own domain.",
      origin: { kind: "catalog", catalogId: "resend" },
      update: "available",
      activeVersion: "ver_resend_2",
      versions: [
        { id: "ver_resend_2", createdAt: "2026-11-16T11:00:00.000Z", author: "agent" },
        { id: "ver_resend_1", createdAt: "2026-11-09T11:00:00.000Z", author: "catalog" },
      ],
      requirements: [
        {
          name: "resend",
          scope: "app",
          provider: "resend",
          providerName: "Resend",
          sites: [],
          credential: "value",
          cardinality: "one",
        },
      ],
      links: [{ requirement: "resend", account: "acc_resend" }],
      tools: [
        { name: "list_emails", description: "List sent emails.", readOnly: true },
        { name: "send_email", description: "Send an email.", readOnly: false },
      ],
      skills: [],
      schedules: [],
      workflows: [],
      webhooks: [],
      hasPage: false,
    },
    mockPlugin({
      id: "plg_gmail",
      name: "Gmail",
      description: "Search and read your mail, and write, send and file it.",
      origin: { kind: "catalog", catalogId: "gmail" },
      update: "current",
      versions: [{ id: "ver_gmail_1", createdAt: "2026-11-14T08:00:00.000Z", author: "catalog" }],
      requirements: [
        {
          name: "gmail",
          scope: "user",
          provider: "gmail",
          providerName: "Google",
          sites: ["https://gmail.googleapis.com"],
          credential: "sealed",
          cardinality: "many",
        },
      ],
      links: [
        { requirement: "gmail", account: "acc_gmail_home" },
        { requirement: "gmail", account: "acc_gmail_work" },
      ],
      rules: {
        [accessTargetKey({
          kind: "plugin",
          pluginId: "plg_gmail",
          source: { kind: "account", accountId: "acc_gmail_work" },
        })]: { own: "ask", tools: { kind: "readOnly" } },
      },
      tools: [
        { name: "search_mail", description: "Search mail.", readOnly: true },
        { name: "read_mail", description: "Read a message.", readOnly: true },
        { name: "write_draft", description: "Write a draft.", readOnly: false },
        { name: "send_mail", description: "Send a message.", readOnly: false },
      ],
    }),
    // On both Macs, and texting Opensteer runs through the first.
    mockMacPlugin("apple-messages", [
      onMac("apple-messages", mockMainDeviceId, "granted", "imessage"),
      onMac("apple-messages", mockMacBookDeviceId, "granted"),
    ]),
    // macOS has not let it in yet.
    mockMacPlugin("apple-calendar", [onMac("apple-calendar", mockMacBookDeviceId, "requestable")]),
    mockPlugin({
      id: mockNotesPluginId,
      name: "Notes search",
      description: "Search the notes on this computer, and add to them.",
      tools: [
        { name: "search_notes", description: "Search notes on this computer.", readOnly: true },
        { name: "append_note", description: "Append text to a note.", readOnly: false },
      ],
      sandbox: false,
      server: {
        kind: "launch",
        installations: [
          {
            deviceId: mockMainDeviceId,
            state: "running",
            desiredState: "running",
            lastError: null,
          },
        ],
        secrets: [{ name: "NOTES_TOKEN", title: "Notes API token", stored: false }],
      },
      updatedAt: "2026-11-10T09:00:00.000Z",
    }),
  ];
}

const seedAccounts: ConnectedAccountView[] = [
  { id: "acc_linear_work", provider: "linear", label: "Work workspace" },
  { id: "acc_linear_home", provider: "linear", label: "Side projects" },
  { id: "acc_stripe_live", provider: "stripe", label: "Live account" },
  { id: "acc_resend", provider: "resend", label: "Transactional key" },
  { id: "acc_github_old", provider: "github", label: "Personal token" },
  { id: "acc_gmail_home", provider: "gmail", label: "alex@example.com" },
  { id: "acc_gmail_work", provider: "gmail", label: "alex@work.example" },
];

/** How each seeded manual webhook is set up at its service, as a plugin declares it. */
const seedWebhookSetups: Record<
  string,
  {
    instructions: string;
    stateSchema: NonNullable<PluginWebhookSetupView["stateSchema"]>;
    secret: "provider" | string;
  }
> = {
  whk_linear_projects: {
    instructions:
      "In Linear, open Settings → API → Webhooks, add a webhook with the address below for Project updates, then paste the signing secret Linear shows and your workspace ID here.",
    stateSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          title: "Workspace ID",
          description: "Shown in Linear under Settings → Workspace.",
        },
      },
      required: ["workspace"],
    },
    secret: "provider",
  },
  whk_stripe_payments: {
    instructions:
      "In the Stripe dashboard, open Developers → Webhooks, add an endpoint with the address below, choose the payment events, and set the signing secret below. Then come back and press Done.",
    stateSchema: { type: "object", properties: {} },
    secret: "whsec_mock_5f2c9a1e7b3d4c8a",
  },
};

export const mockPluginRequests = {
  account: { pluginId: "plg_github", pluginName: "GitHub", requirement: "github" },
  approval: {
    pluginId: "plg_linear",
    pluginName: "Linear",
    tool: "update_issue",
    arguments: { id: "ENG-412", state: "Done", assignee: "sam@example.com", priority: 2 },
  },
  input: {
    pluginId: "plg_linear",
    pluginName: "Linear",
    tool: "create_issue",
    message: "Which team should the new issue go to?",
    schema: {
      type: "object",
      properties: {
        team: {
          type: "string",
          title: "Team",
          oneOf: [
            { const: "ENG", title: "Engineering" },
            { const: "DES", title: "Design" },
            { const: "OPS", title: "Operations" },
          ],
        },
        title: { type: "string", title: "Title", description: "A short summary." },
        priority: { type: "integer", title: "Priority", description: "0 (none) to 4 (low)." },
        notify: { type: "boolean", title: "Tell the team in Slack" },
      },
      required: ["team", "title"],
    },
  },
} as const;
export function mockPluginAccountConsent(): PluginConsentView {
  const plugin = seedPlugins().find((entry) => entry.id === mockPluginRequests.account.pluginId)!;
  return consentOf(plugin, plugin.requirements[0]!);
}

const noPublicAddress =
  "No public callback address is currently available. Webhooks cannot be received; enable Connect or use a public Host address.";

function refusal(
  code: "not_found" | "conflict" | "bad_request" | "forbidden",
  message: string,
  reason?: string,
) {
  return new HostClientRequestError({
    code,
    message,
    status: { not_found: 404, conflict: 409, bad_request: 400, forbidden: 403 }[code],
    ...(reason ? { reason } : {}),
  });
}

export const mockSuggestionsPluginId = `plg_${homeSuggestionsKey}`;
const suggestionId = z.string().min(1).max(64);
const suggestionSetup = z.enum(["offered", "started", "done", "dismissed"]);
const suggestionItem = z.strictObject({
  id: suggestionId,
  title: z.string().max(120),
  detail: z.string().max(200),
  text: z.string().max(4000),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});
const suggestionTools = ["get", "upsert", "remove", "dismiss", "setSetup"];

function mockSuggestions(
  seed: NonNullable<MockHostClientOptions["suggestions"]>,
  changed: (change: PluginChange) => void,
) {
  let setup = seed.setup ?? "offered";
  let items = new Map((seed.items ?? []).map((item) => [item.id, { ...item }]));
  const dismissed = new Set<string>();
  const emit = () => changed({ dataPluginIds: [mockSuggestionsPluginId] });

  function run(tool: string, input: unknown) {
    switch (tool) {
      case "get": {
        z.strictObject({}).parse(input);
        return {
          setup,
          items: parseHomeSuggestions({ setup, items: [...items.values()] }).items.map((item) => ({
            ...item,
          })),
        };
      }
      case "upsert": {
        const args = z.strictObject({ items: z.array(suggestionItem).max(24) }).parse(input);
        const updated = new Map<string, HomeSuggestion>();
        const saved: string[] = [];
        const skipped: string[] = [];
        for (const { id, expiresAt, ...fields } of args.items) {
          if (dismissed.has(id)) skipped.push(id);
          else {
            saved.push(id);
            updated.set(id, { id, ...fields, ...(expiresAt === undefined ? {} : { expiresAt }) });
            items.delete(id);
          }
        }
        const now = Date.now();
        const ordered = [...updated].sort(([a], [b]) => a.localeCompare(b)).concat([...items]);
        const unexpired = ordered.filter(
          ([, item]) => item.expiresAt === undefined || Date.parse(item.expiresAt) > now,
        );
        items = new Map(unexpired.slice(0, 24));
        if (saved.length || unexpired.length < ordered.length) emit();
        return { saved, skipped };
      }
      case "remove": {
        const { ids } = z.strictObject({ ids: z.array(suggestionId) }).parse(input);
        const removed = ids.filter((id) => items.delete(id));
        if (removed.length) emit();
        return { removed };
      }
      case "dismiss": {
        const { id } = z.strictObject({ id: suggestionId }).parse(input);
        items.delete(id);
        dismissed.add(id);
        emit();
        return { dismissed: id };
      }
      case "setSetup": {
        const { state } = z.strictObject({ state: suggestionSetup }).parse(input);
        setup = state;
        emit();
        return { setup };
      }
      default:
        throw refusal("not_found", "That item is unavailable.");
    }
  }

  return (tool: string, input: unknown) => {
    try {
      return rpcSuccess({ version: 1, result: { status: "completed", value: run(tool, input) } });
    } catch (error) {
      if (error instanceof z.ZodError)
        throw refusal("bad_request", "Invalid suggestion arguments.");
      throw error;
    }
  };
}

/** What a mock Home says of a computer a plugin is on. */
export interface MockPluginDevice {
  readonly name: string;
  readonly online: boolean;
  /** Full access, Ask first or No access. */
  readonly access: DeviceChoice;
}

/** Where `plugins.page.view` says the mock plugin page is; `MockPlugins.pageUrl` draws it. */
export const mockPluginPagePath = "/mock-plugin-page";

const slugOf = ({ id }: MockPlugin) => id.replace(/^plg_/u, "");
const iconRefOf = ({ id, name, origin }: MockPlugin) =>
  mockIconFor(origin.kind === "catalog" ? origin.catalogId : id, name);
const placeKey = ({ id }: MockPlugin, deviceId: DeviceId) =>
  accessTargetKey(pluginSourceTarget({ pluginId: id }, { source: { kind: "device", deviceId } }));
/**
 * What a plugin starts with on one more computer, as the Home gives it: the strictest choice made
 * for any computer it is on, so putting it somewhere else never opens it up.
 */
function strictestRule(plugin: MockPlugin, on: readonly DeviceId[]) {
  const chosen = on.flatMap((deviceId) => plugin.rules?.[placeKey(plugin, deviceId)] ?? []);
  return {
    own:
      (["refuse", "ask"] as const).find((rule) => chosen.some(({ own }) => own === rule)) ?? null,
    tools: chosen.reduce<ToolScope>(
      (least, { tools }) => limitedTools(least, tools, plugin.tools),
      allTools,
    ),
  };
}
const wholeRule = ({ rule }: MockPlugin): AccessRule =>
  rule ?? { decision: "allow", tools: allTools };

/** What a company says of the plugins here. */
interface MockPluginCompany {
  readonly gives: ReadonlyMap<string, GivenByCompany>;
  /** Why no other one runs. */
  readonly refuses: string | null;
}

export class MockPlugins {
  readonly #removingWebhooks = new Set<string>();
  readonly catalog = buildCatalog();
  readonly programmableApps = new MockProgrammableApps();
  plugins: MockPlugin[];
  accounts: ConnectedAccountView[];
  scenario: MockPluginScenario;
  engine: PluginEngineStateView;
  readonly #engineListeners = new Set<(engine: PluginEngineStateView) => void>();
  readonly #changed: (change?: PluginChange) => void;
  readonly #accountLinked: (target: PluginRequirementTarget) => void;
  readonly #onPluginRemoved: ((pluginId: string) => void) | undefined;
  readonly #device: ((deviceId: string) => MockPluginDevice | undefined) | undefined;
  readonly #suggestions: ReturnType<typeof mockSuggestions> | undefined;
  /** "Threads from elsewhere": its tools, page and screen, listed only with `elsewhere`. */
  readonly elsewhere = new MockElsewhere(() =>
    this.#changed({ dataPluginIds: [mockElsewherePluginId] }),
  );
  #started: Promise<void> | undefined;
  #nextId = 0;
  #shareAccessCount = 0;
  #runs: PluginScheduledRunView[] = [
    {
      id: "run_linear_stale_1",
      schedule: "Close stale issues",
      status: "awaiting-approval",
      scheduledAt: "2026-11-16T09:00:00.000Z",
      expiresAt: "2026-11-17T09:00:00.000Z",
      failure: null,
      approval: {
        tool: "update_issue",
        arguments: {
          ids: ["ENG-101", "ENG-133"],
          state: "Canceled",
          reason: "No activity in 90 days",
        },
      },
    },
    {
      id: "run_linear_sync_9",
      schedule: "Sync assigned issues",
      status: "succeeded",
      scheduledAt: "2026-11-16T20:45:00.000Z",
      expiresAt: null,
      failure: null,
      approval: null,
    },
    {
      id: "run_linear_sync_8",
      schedule: "Sync assigned issues",
      status: "failed",
      scheduledAt: "2026-11-16T20:30:00.000Z",
      expiresAt: null,
      failure: "Linear answered 503",
      approval: null,
    },
  ];
  /**
   * Runs as they were started; the Host lists them live first, then newest.
   * GitHub's run outlived the account link its current declarations need.
   */
  #workflowRuns: Record<string, PluginWorkflowRunView[]> = {
    plg_linear: [
      ["wfr_0a1", "complete", "2026-11-15T12:00:00.000Z"],
      ["wfr_1b7", "complete", "2026-11-14T09:30:00.000Z"],
      ["wfr_2c4", "errored", "2026-11-13T16:10:00.000Z"],
      ["wfr_3d9", "complete", "2026-11-12T08:00:00.000Z"],
      ["wfr_4e2", "terminated", "2026-11-11T19:45:00.000Z"],
      ["wfr_5f6", "complete", "2026-11-10T07:20:00.000Z"],
      ["wfr_6a8", "running", "2026-11-16T20:10:00.000Z"],
      ["wfr_7b1", "complete", "2026-11-09T11:00:00.000Z"],
      ["wfr_8c3", "complete", "2026-11-08T10:00:00.000Z"],
    ].map(([id, status, createdAt]) => ({
      id: id!,
      workflow: "Import backlog",
      status: status as PluginWorkflowRunView["status"],
      createdAt: createdAt!,
      failure: status === "errored" ? "Row 14 has no title" : null,
    })),
    plg_github: [
      {
        id: "wfr_9d0",
        workflow: "Mirror issues",
        status: "running",
        createdAt: "2026-11-13T08:00:00.000Z",
        failure: null,
      },
    ],
  };
  readonly #webhookSetups = new Map(Object.entries(seedWebhookSetups));

  readonly #engineStartMs: number;
  constructor(options: {
    readonly changed: (change?: PluginChange) => void;
    readonly accountLinked: (target: PluginRequirementTarget) => void;
    readonly onPluginRemoved?: (pluginId: string) => void;
    readonly scenario?: MockPluginScenario;
    readonly suggestions?: MockHostClientOptions["suggestions"];
    /** Adds the plugin whose tool is a mock phone layout's sidebar ("Threads from elsewhere"). */
    readonly elsewhere?: boolean;
    /** The computers a plugin can be on, as the mock Home holds them. */
    readonly device?: (deviceId: string) => MockPluginDevice | undefined;
    /** How long the engine takes to start on its first use. */
    readonly engineStartMs?: number;
  }) {
    this.#device = options.device;
    this.#engineStartMs = options.engineStartMs ?? 1_200;
    this.#changed = options.changed;
    this.#accountLinked = options.accountLinked;
    this.#onPluginRemoved = options.onPluginRemoved;
    const fromAddress =
      typeof globalThis.location?.search === "string"
        ? new URLSearchParams(globalThis.location.search).get("mock-plugins")
        : null;
    this.scenario =
      options.scenario ??
      mockPluginScenarios.find((scenario) => scenario === fromAddress) ??
      "default";
    this.plugins =
      this.scenario === "empty"
        ? []
        : this.scenario === "many"
          ? [...seedPlugins(), ...manyPlugins()]
          : this.scenario === "connect"
            ? [...mockConnectPlugins(), ...seedPlugins()]
            : seedPlugins();
    if (this.scenario === "upgraded") this.macAppsNotAsked();
    if (this.scenario === "update-failed") {
      // One that runs in the Home, one that a Mac took and the other refused, and one that the only
      // Mac it is on refused.
      this.#plugin("plg_linear").update = "failed";
      for (const id of ["plg_apple_messages", "plg_apple_calendar"]) {
        const plugin = this.#plugin(id);
        const [first] = plugin.versions;
        plugin.activeVersion = `${first!.id}_newer`;
        plugin.versions = [
          { ...first!, id: plugin.activeVersion, createdAt: "2026-12-01T08:00:00.000Z" },
          ...plugin.versions,
        ];
        const { app, installations } = plugin.server!;
        const refusal = {
          version: chosenVersionOf(plugin),
          reason: `${app!.name} did not open on this Mac.`,
        };
        plugin.server!.installations = installations.map((row) =>
          row.deviceId === mockMacBookDeviceId ? { ...row, version: 1, refusal } : row,
        );
      }
    }
    if (options.suggestions) {
      this.#suggestions = mockSuggestions(options.suggestions, this.#changed);
      this.plugins.push(
        mockPlugin({
          id: mockSuggestionsPluginId,
          name: "Suggestions",
          description: "What your agents suggest you do next.",
          origin: { kind: "catalog", catalogId: homeSuggestionsKey },
          update: "current",
          tools: suggestionTools.map((name) => ({
            name,
            description: "",
            readOnly: name === "get",
          })),
        }),
      );
    }
    if (options.elsewhere) this.plugins.push(mockElsewherePlugin());
    this.accounts =
      this.scenario === "empty" ? [] : seedAccounts.map((account) => ({ ...account }));
    this.engine =
      this.scenario === "unavailable"
        ? { status: "unavailable", reason: "The plugin engine stopped three times in a row." }
        : this.scenario === "unsupported"
          ? {
              status: "unavailable",
              reason: "Plugins are unavailable: workerd cannot run on this darwin/arm64 system",
              unavailable: { code: "unsupported-system", minimumMacOS: "13.5" },
            }
          : { status: "idle" };
  }

  subscribeEngine(listener: (engine: PluginEngineStateView) => void) {
    this.#engineListeners.add(listener);
    return () => {
      this.#engineListeners.delete(listener);
    };
  }
  #setEngine(engine: PluginEngineStateView) {
    this.engine = engine;
    // A frame arrives after the read that caused it went out, as over a socket.
    setTimeout(() => {
      for (const listener of this.#engineListeners) listener(engine);
    }, 0);
  }
  /** The first use of the engine starts it, which takes a moment. No list or page waits for it. */
  async #ready() {
    if (this.engine.status === "unavailable")
      throw refusal(
        "conflict",
        this.engine.reason ?? "The plugin engine is unavailable.",
        "plugin-engine-unavailable",
      );
    if (this.scenario === "error")
      throw refusal("conflict", "The plugin engine answered with an error.");
    this.#started ??= (async () => {
      this.#setEngine({ status: "starting" });
      await new Promise((resolve) => setTimeout(resolve, this.#engineStartMs));
      this.#setEngine({ status: "ready" });
    })();
    await this.#started;
  }
  /**
   * Adds the mock's page-bearing plugins (HTML pages and HTTP servers) into the unified plugin
   * catalogue, replacing the legacy `apps` array.
   */
  seedPagePlugins(input: {
    readonly computerId: DeviceId;
    readonly taskId: ThreadId | null;
    readonly now: Date;
  }): MockPlugin[] {
    if (this.scenario === "empty") return [];
    const at = input.now.toISOString();
    const make = (spec: {
      readonly id: string;
      readonly name: string;
      readonly versionCount: number;
      readonly taskId: ThreadId | null;
      readonly server: MockPluginServer | null;
    }): MockPlugin => {
      const versions = Array.from({ length: spec.versionCount }, (_, index) => {
        const version = index + 1;
        return {
          id: `ver_${spec.id}_${version}`,
          createdAt: new Date(
            input.now.getTime() - (spec.versionCount - version) * 60_000,
          ).toISOString(),
          author: "agent" as const,
        };
      });
      return mockPlugin({
        id: spec.id,
        name: spec.name,
        activeVersion: versions.at(-1)!.id,
        versions,
        hasPage: true,
        sandbox: false,
        taskId: spec.taskId,
        server: spec.server,
        share: { available: true, entries: [] },
        updatedAt: at,
      });
    };
    const httpServer = (state: MockInstallation["state"]): MockPluginServer => ({
      kind: "start",
      installations: [
        {
          deviceId: input.computerId,
          state,
          desiredState: state === "stopped" ? "stopped" : "running",
          lastError: state === "failed" ? "The server exited before it answered." : null,
        },
      ],
      secrets: [],
    });
    const seeded = [
      make({
        id: "app_10000000-0000-4000-8000-000000000001",
        name: "Trip budget",
        versionCount: 3,
        taskId: input.taskId,
        server: null,
      }),
      make({
        id: "app_10000000-0000-4000-8000-000000000002",
        name: "Ferry tracker",
        versionCount: 2,
        taskId: input.taskId,
        server: httpServer("running"),
      }),
      make({
        id: "app_10000000-0000-4000-8000-000000000003",
        name: "Inventory sync",
        versionCount: 1,
        taskId: input.taskId,
        server: httpServer("stopped"),
      }),
      make({
        id: "app_10000000-0000-4000-8000-000000000004",
        name: "Reading list",
        versionCount: 1,
        taskId: null,
        server: null,
      }),
      make({
        id: "app_10000000-0000-4000-8000-000000000005",
        name: "LinkedIn Room",
        versionCount: 2,
        taskId: input.taskId,
        server: null,
      }),
    ];
    for (const entry of seeded) {
      if (!this.plugins.some((existing) => existing.id === entry.id)) this.plugins.push(entry);
    }
    return seeded;
  }

  /** Finds a plugin in the catalogue by ID, or undefined. */
  find(pluginId: string): MockPlugin | undefined {
    return this.plugins.find((entry) => entry.id === pluginId);
  }

  /** Every plugin summary currently in the catalogue, for tab state projection. */
  #company: MockPluginCompany = { gives: new Map(), refuses: null };
  companyRules(company: MockPluginCompany): void {
    this.#company = company;
    this.#changed();
  }
  /** Why nothing of it runs, as the Home says it. */
  #refused({ id }: MockPlugin): string | null {
    return this.#company.gives.has(id) ? null : this.#company.refuses;
  }

  allSummaries(): PluginSummaryView[] {
    return this.plugins.map((plugin) => this.summary(plugin));
  }

  /** The page `plugins.page.view` opened for `pluginId`, as a `data:` URL. */
  pageUrl(pluginId: string, theme: "light" | "dark", path?: string): string {
    const plugin = this.#plugin(pluginId);
    if (plugin.id === mockElsewherePluginId) return this.elsewhere.page(path, theme);
    if (plugin.sandbox === false) {
      const active = this.versions(plugin).find((entry) => entry.active);
      return this.programmableApps.viewUrl(
        { id: plugin.id, name: plugin.name, version: active?.version ?? 1 },
        theme,
      );
    }
    const document = prepareAppHtml(
      `<!doctype html><html style="font:16px system-ui;padding:24px"><head><title>Plugin page</title></head><body><h1>${plugin.name}</h1><p>Your plugin's page opens here.</p><label>Find an issue <input placeholder="Search issues"></label><p>Connected to your work account</p></body></html>`,
      theme,
    );
    return `data:text/html,${encodeURIComponent(document)}`;
  }

  handleBridge(
    pluginId: string,
    kind: "info" | "rpc",
    payload: Record<string, unknown>,
    nowIso: string,
  ): unknown {
    const plugin = this.#plugin(pluginId);
    const versions = this.versions(plugin);
    const active = versions.find((entry) => entry.active)?.version ?? 1;
    const latest = versions[0]?.version ?? active;
    return this.programmableApps.handleBridge(
      { id: plugin.id, name: plugin.name, version: active, latestVersion: latest },
      kind,
      payload,
      { nowIso },
    );
  }
  #plugin(id: string) {
    const plugin = this.plugins.find((entry) => entry.id === id);
    if (!plugin) throw refusal("not_found", "That plugin isn't installed anymore.");
    return plugin;
  }
  #id(prefix: string) {
    this.#nextId += 1;
    return `${prefix}_${Date.now().toString(36)}${this.#nextId}`;
  }

  #readiness(plugin: MockPlugin, requirement: MockRequirement) {
    const links = plugin.links.filter((link) => link.requirement === requirement.name);
    return links.some((link) => isStale(plugin, link))
      ? "consent-needs-review"
      : !links.length && requirement.cardinality === "one"
        ? "required-but-missing"
        : "usable";
  }

  #server(plugin: MockPlugin): PluginServerView | null {
    const { server } = plugin;
    if (!server) return null;
    const chosen = chosenVersionOf(plugin) || 1;
    return {
      kind: server.kind,
      app: server.app ?? null,
      platforms: server.platforms ?? null,
      multiple: onManyComputers(plugin),
      installations: server.installations.map((row) => {
        const device = this.#device?.(row.deviceId);
        const offline = device !== undefined && !device.online;
        return {
          channel: null,
          refusal: null,
          ...row,
          // What its app never said there is off, and nobody's to know while that Mac is away.
          permissions: (row.permissions ?? []).map(({ permission, state }) => ({
            permission,
            state: state === "unknown" && !offline ? ("requestable" as const) : state,
          })),
          name: device?.name ?? "Mac mini",
          version: row.version ?? chosen,
          state: offline ? "offline" : row.state,
        };
      }),
      secretCount: server.secrets.length,
    };
  }

  /** Its rules, each resolved as core resolves it: the stricter of the plugin's and the computer's. */
  access(plugin: MockPlugin): AccessPluginView {
    const base = wholeRule(plugin);
    const places: Pick<AccessPluginSourceView, "source" | "name" | "device">[] = plugin.server
      ? plugin.server.installations.map(({ deviceId }) => {
          const device = this.#device?.(deviceId);
          return {
            source: { kind: "device", deviceId },
            name: device?.name ?? "Mac mini",
            device: device?.access ?? "allow",
          };
        })
      : plugin.links.flatMap(({ requirement, account }) => {
          const user = plugin.requirements.find(({ name }) => name === requirement);
          return user?.scope === "user"
            ? [
                {
                  source: { kind: "account" as const, accountId: account },
                  name: this.accounts.find(({ id }) => id === account)?.label ?? account,
                  device: null,
                },
              ]
            : [];
        });
    // A mock plugin is on one version everywhere, so every place offers the same.
    const offers = plugin.requirements.every((r) => this.#readiness(plugin, r) === "usable")
      ? byName(plugin.tools).map(({ name, readOnly }) => ({
          name,
          readOnly,
          title: name.replaceAll("_", " ").replace(/^./u, (first) => first.toUpperCase()),
        }))
      : null;
    return {
      pluginId: plugin.id,
      name: plugin.name,
      iconRef: iconRefOf(plugin),
      mark: pluginMark({ origin: plugin.origin, slug: slugOf(plugin) }),
      revision: String(plugin.revision ?? 1),
      limit: base.tools,
      sources: (places.length || plugin.server
        ? places
        : [{ source: { kind: "plugin" as const }, name: plugin.name, device: null }]
      ).map((place) => {
        const saved =
          plugin.rules?.[accessTargetKey(pluginSourceTarget({ pluginId: plugin.id }, place))];
        const own = saved?.own ?? null;
        const decision: AccessDecision =
          place.device === "none" || base.decision === "refuse"
            ? "refuse"
            : (own ?? (base.decision === "ask" || place.device === "ask" ? "ask" : "allow"));
        const tools =
          place.source.kind === "device"
            ? limitedTools(base.tools, saved?.tools ?? allTools, plugin.tools)
            : (saved?.tools ?? base.tools);
        return { ...place, own, decision, tools, offers, agents: [] };
      }),
      tools: offers,
    };
  }

  /** The Macs Messages is on, and what keeps a chat from each, as the Home decides it. */
  messagesComputers(): ChannelComputer[] {
    const plugin = this.plugins.find(
      ({ origin }) => origin.kind === "catalog" && origin.catalogId === "apple-messages",
    );
    const server = plugin && this.#server(plugin);
    if (!server) return [];
    const { sources } = this.access(plugin);
    return server.installations.map((place) => {
      const { decision, tools } = sources.find(
        ({ source }) => source.kind === "device" && source.deviceId === place.deviceId,
      )!;
      const missing =
        decision === "refuse"
          ? "off"
          : tools.kind === "readOnly"
            ? "read-only"
            : pluginPermissionsOff(place).some((permission) => permission !== "contacts")
              ? "permissions"
              : place.state === "offline"
                ? "offline"
                : null;
      return {
        provider: "imessage",
        runnerId: RunnerIdSchema.parse(place.deviceId),
        name: place.name,
        pluginId: plugin.id,
        missing,
      };
    });
  }

  /** Every plugin's rules, as `access.get` lists them. */
  accessViews(): AccessPluginView[] {
    return this.installedOrder().map(({ id }) => this.access(this.#plugin(id)));
  }

  /** What is chosen for the whole plugin, whatever is chosen for one computer or account. */
  rule(pluginId: string): AccessRule {
    return wholeRule(this.#plugin(pluginId));
  }

  setAccess(change: Extract<AccessChange, { kind: "plugin" }>): void {
    const plugin = this.#plugin(change.pluginId);
    const base = wholeRule(plugin);
    const rules = { ...plugin.rules };
    const chosen = accessTargetKey(pluginSourceTarget(change, change));
    const computers = (plugin.server?.installations ?? []).map(({ deviceId }) => ({
      key: placeKey(plugin, deviceId),
      device: this.#device?.(deviceId)?.access ?? "allow",
    }));
    if (change.source.kind === "plugin") {
      plugin.rule = {
        decision: change.rule ?? base.decision,
        tools: change.tools ?? base.tools,
      };
      for (const { key, device } of computers)
        rules[key] = {
          own: change.rule
            ? underWholePlugin({ device }, change.rule).own
            : (rules[key]?.own ?? null),
          tools: change.tools ? allTools : (rules[key]?.tools ?? allTools),
        };
    } else {
      const on = change.rule === "allow" || change.rule === "ask";
      if (on && base.decision === "refuse" && computers.some(({ key }) => key === chosen)) {
        // Off everywhere, and only this computer was chosen: the others stay off.
        plugin.rule = { ...base, decision: "ask" };
        for (const { key } of computers)
          rules[key] = { tools: rules[key]?.tools ?? allTools, own: "refuse" };
      }
      rules[chosen] = {
        own: change.rule === undefined ? (rules[chosen]?.own ?? null) : change.rule,
        tools:
          change.tools ??
          rules[chosen]?.tools ??
          (change.source.kind === "device" ? allTools : base.tools),
      };
    }
    plugin.rules = rules;
    plugin.revision = (plugin.revision ?? 1) + 1;
  }

  /** The Mac plugins as they are just after the move to one plugin system: macOS has not asked. */
  macAppsNotAsked(): void {
    for (const { server } of this.plugins)
      if (server?.app)
        server.installations = server.installations.map((row) =>
          withPermissions(row, "requestable"),
        );
  }

  /** Puts a plugin on one of its versions. A computer that is away goes on with the one it has. */
  #choose(plugin: MockPlugin, versionId: string): void {
    const before = chosenVersionOf(plugin);
    plugin.activeVersion = versionId;
    if (plugin.server && plugin.server.kind !== "start")
      plugin.server.installations = plugin.server.installations.map(
        ({ version, refusal: _, ...row }) =>
          this.#device?.(row.deviceId)?.online === false
            ? { ...row, version: version ?? before }
            : row,
      );
  }

  /** A computer is there again: it takes over the versions chosen while it was away. */
  connected(deviceId: string): void {
    const behind = this.plugins.filter(({ server }) =>
      server?.installations.some((row) => row.deviceId === deviceId && row.version && !row.refusal),
    );
    if (!behind.length) return;
    for (const { server } of behind)
      server!.installations = server!.installations.map(({ version, ...row }) =>
        row.deviceId === deviceId || !version ? row : { ...row, version },
      );
    const pluginIds = behind.map(({ id }) => id);
    this.#changed({ pluginIds, viewPluginIds: pluginIds });
  }

  /** The person allowed a plugin's own app in macOS, on one Mac. */
  allowApp(bundleId: string, deviceId: string): void {
    const plugin = this.plugins.find(({ server }) => server?.app?.bundleId === bundleId);
    if (!plugin?.server) return;
    plugin.server.installations = plugin.server.installations.map((row) =>
      row.deviceId === deviceId ? withPermissions(row, "granted") : row,
    );
    this.#changed({ pluginIds: [plugin.id], viewPluginIds: [plugin.id] });
  }

  /** Resetting a device clears what was chosen for the plugins on it. */
  resetDevice(deviceId: DeviceId): void {
    for (const plugin of this.plugins) {
      const key = placeKey(plugin, deviceId);
      if (!plugin.rules?.[key]) continue;
      delete plugin.rules[key];
      plugin.revision = (plugin.revision ?? 1) + 1;
    }
  }

  /** The one answer everywhere it works, or null where its places differ. */
  #decision(plugin: MockPlugin): AccessDecision | null {
    const [first, ...rest] = this.access(plugin).sources;
    if (!first) return wholeRule(plugin).decision;
    return rest.every(({ decision }) => decision === first.decision) ? first.decision : null;
  }

  summary(plugin: MockPlugin): PluginSummaryView {
    const active = this.versions(plugin).find((version) => version.active);
    const company = this.#company.gives.get(plugin.id);
    const refused = this.#refused(plugin);
    return {
      id: plugin.id,
      name: plugin.name,
      slug: slugOf(plugin),
      description: plugin.description ?? null,
      iconRef: iconRefOf(plugin),
      origin: plugin.origin,
      author: active?.author ?? plugin.versions.at(-1)?.author ?? "agent",
      ...(company ? { company } : {}),
      ...(refused === null ? {} : { refused }),
      version: active?.version ?? null,
      chosenVersion: chosenVersionOf(plugin) || null,
      decision: this.#decision(plugin),
      accounts: plugin.requirements.map((requirement) => ({
        requirement: requirement.name,
        scope: requirement.scope,
        providerName: requirement.providerName,
        readiness: this.#readiness(plugin, requirement),
      })),
      server: this.#server(plugin),
      update: plugin.update ?? null,
      hasPage: plugin.hasPage,
      shared: Boolean(plugin.share?.entries.length),
      taskId: plugin.taskId ?? null,
      updatedAt:
        plugin.updatedAt ??
        plugin.versions.find(({ id }) => id === plugin.activeVersion)?.createdAt ??
        new Date(0).toISOString(),
    };
  }

  detail(plugin: MockPlugin): InstalledPluginView {
    const ready = plugin.requirements.every((r) => this.#readiness(plugin, r) === "usable");
    const off = this.#decision(plugin) === "refuse";
    return {
      plugin: this.summary(plugin),
      access: this.access(plugin),
      requirements: plugin.requirements.map((r) => ({
        name: r.name,
        scope: r.scope,
        provider: r.provider,
        providerName: r.providerName,
        cardinality: r.cardinality,
        readiness: this.#readiness(plugin, r),
        consent: plugin.activeVersion ? consentOf(plugin, r) : null,
        links: plugin.links
          .filter((link) => link.requirement === r.name)
          .map((link) => ({
            account: this.accounts.find((account) => account.id === link.account) ?? {
              id: link.account,
              provider: r.provider,
              label: link.account,
            },
            current: !isStale(plugin, link),
          })),
      })),
      ...(plugin.importWarnings ? { importWarnings: plugin.importWarnings } : {}),
      skills:
        ready && plugin.activeVersion
          ? byName(plugin.skills).slice(0, pluginDetailPreview.skills)
          : null,
      skillCount: ready && plugin.activeVersion ? plugin.skills.length : 0,
      versions: this.versions(plugin).slice(0, pluginDetailPreview.versions),
      versionCount: plugin.versions.length,
      schedules: plugin.schedules,
      workflows: ready ? plugin.workflows : null,
      webhooks: plugin.webhooks,
      // The Host's own sentences for background work that can't run.
      backgroundUnavailable:
        this.#refused(plugin) ??
        (off
          ? "This plugin is off. Its schedules, webhooks and workflows cannot run."
          : plugin.links.some((link) => isStale(plugin, link))
            ? "Until you allow its account again, its schedules, webhooks and workflows cannot run."
            : null),
      webhookUnavailable:
        this.scenario === "local-only" && plugin.webhooks.length ? noPublicAddress : null,
      page: plugin.hasPage
        ? {
            reference: { kind: "plugin", pluginId: plugin.id },
            // As on the Host: only turning the plugin off closes its page.
            unavailable:
              this.#refused(plugin) ?? (off ? "Set this plugin to Allow to open its page." : null),
          }
        : null,
      share: plugin.hasPage ? (plugin.share ?? { available: true, entries: [] }) : null,
      hosted: plugin.hosted ?? null,
    };
  }

  #serverInstallation(plugin: MockPlugin, deviceId?: string) {
    const rows = plugin.server?.installations ?? [];
    if (!deviceId && rows.length > 1)
      throw refusal("bad_request", "Choose a device for this plugin server.");
    const row = deviceId ? rows.find((entry) => entry.deviceId === deviceId) : rows[0];
    if (!row) throw refusal("not_found", "That item is unavailable.");
    return { rows, row };
  }

  versions(plugin: MockPlugin) {
    const chronological = [...newestFirst(plugin.versions)].reverse();
    const chosen = chosenVersionOf(plugin);
    // As on the Host: until one Mac took an app's version over, the one before is what works.
    const placed =
      plugin.server?.kind === "app"
        ? plugin.server.installations.map(({ version }) => version ?? chosen)
        : [];
    const working = !placed.length || placed.includes(chosen) ? chosen : Math.max(...placed);
    return chronological
      .map((version, index) => ({
        version: index + 1,
        id: version.id,
        createdAt: version.createdAt,
        active: index + 1 === working,
        author: version.author,
      }))
      .reverse();
  }

  /** The order the Host lists installed plugins in: by name. */
  installedOrder(filter?: PluginsInstalledFilter) {
    const query = filter?.query?.trim().toLocaleLowerCase() ?? "";
    return this.plugins
      .filter(
        (plugin) =>
          (filter?.hasPage === undefined || plugin.hasPage === filter.hasPage) &&
          (filter?.deviceId === undefined ||
            !!plugin.server?.installations.some((row) => row.deviceId === filter.deviceId)) &&
          (query === "" || plugin.name.toLocaleLowerCase().includes(query)),
      )
      .map((plugin) => this.summary(plugin))
      .filter(({ id }) => filter?.pluginId === undefined || id === filter.pluginId)
      .sort(
        (a, b) =>
          a.name.toLocaleLowerCase().localeCompare(b.name.toLocaleLowerCase()) ||
          a.id.localeCompare(b.id),
      );
  }

  review(target: PluginRequirementTarget): PluginAccountReviewView {
    const plugin = this.#plugin(target.pluginId);
    const requirement = plugin.requirements.find(
      (r) => r.name === target.requirement && r.scope === target.scope,
    );
    if (!requirement)
      throw refusal(
        "conflict",
        "This plugin no longer asks for that account.",
        "plugin-consent-changed",
      );
    return {
      plugin: {
        id: plugin.id,
        name: plugin.name,
        author: this.summary(plugin).author,
        iconRef: mockIconRef(plugin.name),
      },
      requirement: {
        name: requirement.name,
        scope: requirement.scope,
        provider: requirement.provider,
        providerName: requirement.providerName,
        cardinality: requirement.cardinality,
      },
      consent: consentOf(plugin, requirement),
      signIn: this.#signIn(target) !== null,
      methods: !mockTakesKey(requirement)
        ? []
        : [
            {
              method: "apiKey",
              label: "API key",
              fields: [
                {
                  name: "token",
                  title: requirement.provider === "github" ? "Personal access token" : "API key",
                  description: `Create one in your ${requirement.providerName} settings.`,
                  type: "string",
                  choices: null,
                  required: true,
                  plain: false,
                },
                ...(requirement.provider === "github"
                  ? [
                      {
                        name: "baseUrl",
                        title: "Enterprise server",
                        description: "Leave empty for github.com.",
                        type: "string" as const,
                        choices: null,
                        required: false,
                        plain: true,
                      },
                    ]
                  : []),
              ],
            },
          ],
      accounts: this.accounts.filter((account) => account.provider === requirement.provider),
      linked: plugin.links
        .filter((link) => link.requirement === requirement.name)
        .map((link) => link.account),
      stale: plugin.links
        .filter((link) => link.requirement === requirement.name && isStale(plugin, link))
        .map((link) => link.account),
    };
  }
  /** The person's own apps, and the services installed plugins sign in to that take one. */
  #ownSignInApps() {
    const services = new Map<string, PluginSignInView>();
    for (const plugin of this.plugins)
      for (const { name, scope } of plugin.requirements) {
        const target = { pluginId: plugin.id, requirement: name, scope };
        const signIn = this.#signIn(target);
        if (!signIn || signIn.app === "opensteer") continue;
        const entry = services.get(this.#issuer(signIn));
        const row = { pluginId: plugin.id, pluginName: plugin.name };
        services.set(this.#issuer(signIn), {
          service: signIn.service,
          plugins: [...(entry?.plugins ?? []), row],
          target: entry?.target ?? target,
        });
      }
    return {
      ownApps: this.#apps.map(({ id, clientId, issuer }) => ({
        id,
        clientId,
        service: services.get(issuer)?.service ?? {
          name: new URL(issuer).hostname,
          appsUrl: null,
        },
        target: services.get(issuer)?.target,
      })),
      signIns: [...services.values()].sort((a, b) => a.service.name.localeCompare(b.service.name)),
    };
  }
  #signIn(target: PluginRequirementTarget): MockSignIn | null {
    const plugin = this.#plugin(target.pluginId);
    const requirement = plugin.requirements.find((r) => r.name === target.requirement);
    return !requirement || plugin.apiKeyOnly ? null : mockSignInOf(requirement);
  }

  /* ---- Sign-in ---- */

  readonly #connections = new Map<string, PluginRequirementTarget>();
  readonly #attempts = new Map<
    string,
    {
      readonly target: PluginRequirementTarget;
      readonly connection: string;
      readonly startedAt: number;
      readonly expiresAt: string;
      status: PluginOAuthStatus["status"];
      account: string | null;
      /** Codes entered for it, kept once it works. */
      readonly app: { issuer: string; clientId: string; clientSecret?: string | undefined } | null;
    }
  >();
  /** The person's own apps, one for each service. */
  #apps: { id: string; issuer: string; clientId: string; hasSecret: boolean }[] = [];
  #issuer({ service }: MockSignIn) {
    return `https://${service.name.toLocaleLowerCase().replace(/[^a-z0-9]+/gu, "-")}.example/oauth`;
  }
  #saveApp(app: { issuer: string; clientId: string; clientSecret?: string | undefined }) {
    const saved = {
      id: this.#apps.find(({ issuer }) => issuer === app.issuer)?.id ?? this.#id("oac"),
      issuer: app.issuer,
      clientId: app.clientId,
      hasSecret: app.clientSecret !== undefined,
    };
    this.#apps = [...this.#apps.filter(({ issuer }) => issuer !== app.issuer), saved];
    this.#changed();
    return saved;
  }
  /** What a connection offers now; its review digest changes whenever that does. */
  #methods(connection: string): Omit<PluginOAuthMethods, "type"> {
    const target = this.#connections.get(connection);
    if (!target) throw refusal("not_found", "Plugin sign-in is unavailable or expired");
    const review = this.review(target);
    const signIn = this.#signIn(target);
    const scenario = this.#signInScenario();
    const issuer = signIn && this.#issuer(signIn);
    const clients = this.#apps
      .filter((app) => app.issuer === issuer)
      .map((app) => ({ ...app, source: "manual", createdAt: "2026-11-16T12:00:00.000Z" }));
    // Signed out of the Opensteer account, none of its own apps are there to sign in with.
    const signedOut = scenario === "signed-out";
    const ready = signIn?.app !== "needed" && !signedOut;
    return {
      connection,
      consent: review.consent,
      redirectUri: "https://accounts.opensteer.com/v1/oauth-broker/callback/plugin",
      methods: (signIn?.methods ?? []).map((method) => ({
        method,
        oneClick: ready,
        service: signIn!.service,
        ownApp: signIn!.app !== "opensteer",
        review: digest(`${connection}:${method}:${JSON.stringify(clients)}`)
          .slice(0, 43)
          .replace(/[^A-Za-z0-9_-]/gu, "A"),
        setup: {
          kind: "oauth2",
          grant: "authorization_code",
          mode: ready ? "automatic" : "client-required",
          scopes: [...signIn!.scopes],
          resource: { value: null, source: "none" },
          issuer: issuer!,
          clients,
          tokenEndpointAuthMethod: "client_secret_post",
          ...(ready
            ? { firstParty: { label: "Opensteer" } }
            : { oneClickUnavailable: signedOut ? "account-not-linked" : "no-provider-app" }),
        },
      })),
    };
  }
  /**
   * `?mock-plugin-signin=` ends sign-ins as `denied`, `failed`, `rejected`, `expired` or `slow`,
   * refuses them, or prepares them `signed-out` of the Opensteer account.
   */
  #signInScenario() {
    return typeof globalThis.location?.search === "string"
      ? new URLSearchParams(globalThis.location.search).get("mock-plugin-signin")
      : null;
  }
  #attemptStatus(id: string, returned = false): PluginOAuthStatus {
    const attempt = this.#attempts.get(id);
    if (!attempt) throw refusal("not_found", "Plugin sign-in is unavailable or expired");
    const scenario = this.#signInScenario();
    const due =
      returned || Date.now() - attempt.startedAt >= (scenario === "slow" ? 60_000 : 2_500);
    if (attempt.status === "launched" && due) {
      if (scenario === "denied") attempt.status = "denied";
      else if (scenario === "failed" || scenario === "rejected") attempt.status = "failed";
      else if (scenario === "expired") attempt.status = "expired";
      else {
        const { provider, providerName } = this.review(attempt.target).requirement;
        const others = this.accounts.filter((other) => other.provider === provider).length;
        const account: ConnectedAccountView = {
          id: this.#id("acc"),
          provider,
          label: others ? `${providerName} ${others + 1}` : providerName,
        };
        this.accounts.push(account);
        // The Host learns whose account it is a moment after it is connected.
        setTimeout(() => {
          const identity = others ? `me+${others + 1}@example.com` : "me@example.com";
          account.identity = identity;
          if (account.label.startsWith(providerName)) account.label = identity;
          this.#changed();
        }, 1_200);
        this.#link(attempt.target, account.id);
        if (attempt.app) this.#saveApp(attempt.app);
        attempt.status = "completed";
        attempt.account = account.id;
      }
    }
    return {
      attemptId: IntegrationAuthorizationAttemptIdSchema.parse(id),
      connection: attempt.connection,
      account: attempt.account,
      expiresAt: attempt.expiresAt,
      status: attempt.status,
      failureCode:
        attempt.status !== "failed"
          ? null
          : scenario === "rejected"
            ? "client-rejected"
            : "scope-escalation",
    };
  }

  signInReads(): Pick<
    HostApiHandlers,
    "plugin.authorization.get" | "plugin.authorization.methods"
  > {
    return {
      "plugin.authorization.get": async ({ attemptId }) =>
        rpcSuccess(this.#attemptStatus(attemptId)),
      "plugin.authorization.methods": async ({ connection }) =>
        rpcSuccess(this.#methods(connection)),
    };
  }

  async signInCommand(command: MockSignInCommand): Promise<MockSignInResult> {
    await this.#ready();
    switch (command.type) {
      case "plugin.authorization.prepare": {
        const target = {
          pluginId: command.input.plugin,
          requirement: command.input.requirement,
          scope: command.input.scope,
        };
        this.review(target);
        const connection = `con_${crypto.randomUUID()}`;
        this.#connections.set(connection, target);
        return { type: command.type, ...this.#methods(connection) };
      }
      case "plugin.authorization.begin": {
        const input = command.input;
        const offered = this.#methods(input.connection);
        const method = offered.methods.find((entry) => entry.method === input.method);
        if (this.#signInScenario() === "account-link")
          throw refusal(
            "conflict",
            "Link this Host to Opensteer account before starting sign-in remotely",
            "plugin-account-link-required",
          );
        if (
          !method ||
          method.review !== input.review ||
          offered.consent.digest !== input.consent.digest ||
          this.#signInScenario() === "changed"
        )
          throw refusal(
            "conflict",
            "Sign-in scopes or client configuration changed. Review them again.",
            "plugin-consent-changed",
          );
        const target = this.#connections.get(input.connection)!;
        this.#connections.delete(input.connection);
        const client = input.client;
        const signIn = this.#signIn(target);
        const attemptId = IntegrationAuthorizationAttemptIdSchema.parse(
          `ioa_${crypto.randomUUID()}`,
        );
        const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
        this.#attempts.set(attemptId, {
          target,
          connection: input.connection,
          startedAt: Date.now(),
          expiresAt,
          status: "launched",
          account: null,
          app:
            client && "clientId" in client && client.save && signIn
              ? { ...client, issuer: this.#issuer(signIn) }
              : null,
        });
        return {
          type: command.type,
          attemptId,
          connection: input.connection,
          expiresAt,
          launchTicket: "t".repeat(43),
        };
      }
      case "plugin.authorization.return":
        return { type: command.type, ...this.#attemptStatus(command.attemptId, true) };
      case "plugin.authorization.cancel": {
        const attempt = this.#attempts.get(command.attemptId);
        if (attempt?.status === "launched") attempt.status = "cancelled";
        return { type: command.type, ...this.#attemptStatus(command.attemptId) };
      }
      case "plugin.oauthApp.save":
        return { type: command.type, client: this.#saveApp(command.input) };
      case "plugin.oauthApp.remove": {
        this.#apps = this.#apps.filter((app) => app.id !== command.client);
        this.#changed();
        return { type: command.type };
      }
    }
  }

  #link(target: PluginRequirementTarget, accountId: string) {
    const plugin = this.#plugin(target.pluginId);
    const requirement = plugin.requirements.find((r) => r.name === target.requirement);
    plugin.links = [
      ...plugin.links.filter(
        (link) =>
          link.requirement !== target.requirement ||
          (requirement?.cardinality === "many" && link.account !== accountId),
      ),
      { requirement: target.requirement, account: accountId, asks: asksOf(plugin) },
    ];
    this.#accountLinked(target);
    this.#changed();
  }

  #catalogEntry(entry: PluginCatalogEntryView): PluginCatalogEntryView {
    const installed = this.plugins.find(
      ({ origin }) => origin.kind === "catalog" && origin.catalogId === entry.id,
    );
    return { ...entry, pluginId: installed ? this.summary(installed).id : null };
  }

  reads(): Pick<HostApiHandlers, MockPluginReadKey> {
    const filterScope = (filter?: PluginsInstalledFilter) =>
      `installed:${JSON.stringify([filter?.hasPage, filter?.query?.trim().toLocaleLowerCase(), filter?.pluginId, filter?.deviceId])}`;
    return {
      "plugins.call": async ({ pluginId, version, tool, input, readOnly }) => {
        const plugin = this.find(pluginId);
        const run =
          pluginId === mockSuggestionsPluginId
            ? this.#suggestions
            : pluginId === mockElsewherePluginId
              ? (name: string, args: unknown) => {
                  try {
                    const value = this.elsewhere.run(name, args);
                    return rpcSuccess({ version: 1, result: { status: "completed", value } });
                  } catch (error) {
                    if (error instanceof z.ZodError)
                      throw refusal("bad_request", "Invalid thread arguments.");
                    throw error;
                  }
                }
              : undefined;
        // As the Home: the sidebar's read of an Off plugin says so.
        if (readOnly && plugin && this.#decision(plugin) === "refuse")
          return rpcSuccess({
            version: 1,
            result: {
              status: "refused",
              code: "plugin_off",
              reason: "This plugin is off, so its tool was not called.",
            },
          });
        if (
          !run ||
          !plugin ||
          this.#decision(plugin) === "refuse" ||
          plugin.activeVersion === null ||
          (version !== undefined && version !== 1)
        )
          // As the Home answers: the refusal's code, not a mock failure.
          return {
            ok: false as const,
            error: {
              code: "not_found" as const,
              message: "That item is unavailable.",
              retryable: false,
            },
          };
        const declared = plugin.tools.find(({ name }) => name === tool);
        if (readOnly && declared && !declared.readOnly)
          return rpcSuccess({
            version: 1,
            result: {
              status: "refused",
              code: "not_read_only",
              reason: `${tool} is not a read tool, so it was not called.`,
            },
          });
        return run(tool, input);
      },
      "plugins.page.view": async ({ pluginId }) => {
        const plugin = this.find(pluginId);
        if (!plugin || plugin.sandbox !== false) await this.#ready();
        const found = this.#plugin(pluginId);
        if (!found.hasPage || this.#decision(found) === "refuse")
          throw refusal("not_found", "Plugin page is unavailable");
        if (found.server && found.server.installations[0]?.state !== "running")
          throw refusal("conflict", "This plugin's server is not running.");
        // The page itself is a `data:` URL the client builds (`pageUrl`): with the app frame's
        // script in it, it is longer than any entry URL the Host may send.
        return rpcSuccess({ path: mockPluginPagePath, title: found.name });
      },
      "plugins.installed.list": async (filter) => {
        if (this.scenario === "error")
          throw refusal("conflict", "The plugin engine answered with an error.");
        const page = mockPage(
          this.installedOrder(filter),
          filterScope(filter),
          undefined,
          pluginsInstalledPageMax,
        );
        return rpcSuccess({ engine: this.engine, plugins: page.items, cursor: page.cursor });
      },
      "plugins.installed.page": async ({ cursor, ...filter }) => {
        const page = mockPage(
          this.installedOrder(filter),
          filterScope(filter),
          cursor,
          pluginsInstalledPageMax,
        );
        return rpcSuccess({ plugins: page.items, cursor: page.cursor });
      },
      "plugins.hosted.logs": async ({ pluginId }) => {
        const plugin = this.find(pluginId);
        if (!plugin || plugin.sandbox !== false) await this.#ready();
        const found = this.#plugin(pluginId);
        if (!found.hosted) throw refusal("not_found", "This plugin is not hosted in the cloud.");
        return rpcSuccess({
          pluginId: found.id,
          deploymentId: found.hosted.deploymentId,
          logs: `[hosted] ${found.name} listening on :8080\n`,
          truncated: false,
        });
      },
      "plugins.server.secrets.list": async ({ pluginId, deviceId }) => {
        const found = this.#plugin(pluginId);
        if (!found.server) throw refusal("not_found", "This plugin has no server.");
        const rows = found.server.installations;
        if (!deviceId && rows.length > 1)
          return {
            ok: false as const,
            error: {
              code: "bad_request" as const,
              message: "Choose a device for this plugin server.",
              retryable: false,
            },
          };
        const selected = deviceId ? rows.find((entry) => entry.deviceId === deviceId) : rows[0];
        if (!selected)
          return {
            ok: false as const,
            error: {
              code: "not_found" as const,
              message: "That item is unavailable.",
              retryable: false,
            },
          };
        const secrets = found.server.secretsByDevice?.[selected.deviceId] ?? found.server.secrets;
        return rpcSuccess({ secrets: secrets.map((secret) => ({ ...secret })) });
      },
      "plugins.get": async ({ pluginId }) =>
        rpcSuccess(hostApi["plugins.get"].success.parse(this.detail(this.#plugin(pluginId)))),
      "plugins.skills.list": async ({ pluginId, cursor }) => {
        const found = this.#plugin(pluginId);
        const skills = this.detail(found).skills === null ? [] : byName(found.skills);
        const page = mockPage(
          skills,
          `skills:${pluginId}:${found.activeVersion}`,
          cursor,
          pluginDetailPageMax,
        );
        return rpcSuccess({ skills: page.items, cursor: page.cursor });
      },
      "plugins.versions.list": async ({ pluginId, cursor }) => {
        const found = this.#plugin(pluginId);
        const page = mockPage(
          this.versions(found),
          `versions:${pluginId}`,
          cursor,
          pluginDetailPageMax,
        );
        return rpcSuccess({ versions: page.items, cursor: page.cursor });
      },
      "plugins.catalog.list": async ({ search, cursor, limit }) => {
        const text = search?.trim().toLocaleLowerCase() ?? "";
        // Where only the company's own may be here, the Home lists no other.
        const { gives, refuses } = this.#company;
        const catalog = this.catalog
          .map((entry) => this.#catalogEntry(entry))
          .filter(({ pluginId }) => refuses === null || (pluginId !== null && gives.has(pluginId)));
        const matched = text
          ? catalog.filter((entry) =>
              `${entry.id} ${entry.name}`.toLocaleLowerCase().includes(text),
            )
          : catalog;
        const offset = cursor ? Number(cursor.split(":")[1]) : 0;
        if (cursor && (cursor.split(":")[0] !== text || !Number.isInteger(offset)))
          throw refusal("bad_request", "Catalog changed or cursor is invalid; restart the listing");
        const items = matched.slice(offset, offset + (limit ?? 30));
        const next = offset + items.length;
        // A weak link takes a moment per page; enough to see the loading row.
        await new Promise((resolve) => setTimeout(resolve, 250));
        return rpcSuccess({
          items,
          cursor: next < matched.length ? `${text}:${next}` : null,
          catalog: "listed" as const,
        });
      },
      "plugins.icons.get": async ({ refs }) =>
        rpcSuccess({
          icons: refs.flatMap((ref) => {
            const image = mockIconImages.get(ref);
            return image ? [{ ref, image }] : [];
          }),
        }),
      "plugins.catalog.get": async ({ catalogId }) => {
        const entry = this.catalog.find((candidate) => candidate.id === catalogId);
        if (!entry) throw refusal("not_found", "Catalog entry not found");
        return rpcSuccess(this.#catalogEntry(entry));
      },
      "plugins.accounts.list": async () => {
        const requirements = this.plugins.flatMap((plugin) => plugin.requirements);
        return rpcSuccess({
          accounts: this.accounts
            .map((account) => ({
              ...account,
              providerName:
                requirements.find((r) => r.provider === account.provider)?.providerName ??
                `${account.provider[0]!.toLocaleUpperCase()}${account.provider.slice(1).replace(/[-_]+/gu, " ")}`,
              links: this.plugins
                .filter((plugin) => plugin.links.some((link) => link.account === account.id))
                .map((plugin) => ({ pluginId: plugin.id, pluginName: plugin.name }))
                .sort((a, b) => a.pluginName.localeCompare(b.pluginName)),
            }))
            .sort(
              (a, b) =>
                a.providerName.localeCompare(b.providerName) || a.label.localeCompare(b.label),
            ),
          ...this.#ownSignInApps(),
        });
      },
      "plugins.account.review": async (target) => {
        await this.#ready();
        return rpcSuccess(this.review(target));
      },
      "plugins.schedule.runs": async ({ pluginId, cursor, pending }) => {
        await this.#ready();
        this.#plugin(pluginId);
        const runs = pluginId === "plg_linear" ? this.#runs : [];
        const page = mockPage(
          runs.filter(({ status }) => status === "awaiting-approval"),
          `approvals:${pluginId}`,
          cursor,
          pluginScheduleApprovalsPageMax,
        );
        return rpcSuccess({
          pending: page.items,
          cursor: page.cursor,
          runs: cursor
            ? []
            : (pending ? runs.filter(({ status }) => status === "awaiting-approval") : runs).slice(
                0,
                pluginRunsMax,
              ),
        });
      },
      "plugins.workflow.runs": async ({ pluginId, workflow, cursor, runIds }) => {
        await this.#ready();
        this.#plugin(pluginId);
        // As the Host pages: newest first by creation, unfinished runs added to the first page.
        const runs = newestFirst(
          (this.#workflowRuns[pluginId] ?? []).filter(
            (run) => workflow === undefined || run.workflow === workflow,
          ),
        );
        if (runIds)
          return rpcSuccess({ runs: runs.filter(({ id }) => runIds.includes(id)), cursor: null });
        const lane = cursor
          ? []
          : runs.filter(pluginWorkflowRunLive).slice(0, Math.floor(pluginRunsMax / 2));
        const page = mockPage(
          runs,
          `runs:${pluginId}:${workflow ?? ""}`,
          cursor,
          pluginRunsMax - lane.length,
        );
        return rpcSuccess({
          runs: [...lane, ...page.items.filter((run) => !lane.includes(run))],
          cursor: page.cursor,
        });
      },
      "plugins.webhook.setup.get": async ({ pluginId, webhookId }) => {
        const webhook = this.#plugin(pluginId).webhooks.find((entry) => entry.id === webhookId);
        if (!webhook) throw refusal("not_found", "That webhook is gone.");
        const setup = this.#webhookSetups.get(webhook.id);
        const step = this.#removingWebhooks.has(webhook.id)
          ? "remove"
          : webhook.status === "setup-required"
            ? "configure"
            : "done";
        return rpcSuccess({
          unavailable: this.scenario === "local-only" ? noPublicAddress : null,
          step,
          webhook,
          callbackUrl: `https://hooks.opensteer.example/hooks/v1/plugins/${pluginId}/${webhook.id}`,
          instructions:
            step === "remove"
              ? "Remove this webhook in the service settings, then confirm below."
              : step === "configure"
                ? (setup?.instructions ?? null)
                : null,
          revision: step === "configure" ? "mock-webhook-1" : null,
          stateSchema: step === "configure" ? (setup?.stateSchema ?? {}) : null,
          signingSecret:
            step === "configure" && setup && setup.secret !== "provider" ? setup.secret : null,
        });
      },
    };
  }

  async command(command: PluginCommand): Promise<PluginCommandResult> {
    const targetPlugin =
      "pluginId" in command && command.pluginId ? this.find(command.pluginId) : undefined;
    if (!targetPlugin || targetPlugin.sandbox !== false) await this.#ready();
    const nowIso = new Date().toISOString();
    switch (command.type) {
      case "plugins.publish":
      case "plugins.connection.set":
        throw refusal("not_found", "That item is unavailable.");
      case "plugins.server.install":
      case "plugins.server.uninstall": {
        const plugin = this.#plugin(command.pluginId);
        const server = plugin.server;
        if (!server) throw refusal("not_found", "This plugin has no server.");
        const deviceId = command.deviceId;
        const version = chosenVersionOf(plugin) || 1;
        const held = server.installations.find((row) => row.deviceId === deviceId);
        if (command.type === "plugins.server.uninstall" && !held)
          throw refusal("not_found", "That item is unavailable.");
        // One that is on a single computer moves when it is put on another.
        const kept = server.installations.filter(
          (row) =>
            row.deviceId !== deviceId &&
            (command.type === "plugins.server.uninstall" || onManyComputers(plugin)),
        );
        const catalogId = plugin.origin.kind === "catalog" ? plugin.origin.catalogId : null;
        const installations =
          command.type === "plugins.server.uninstall"
            ? kept
            : [
                ...kept,
                held ??
                  (server.kind === "app" && catalogId
                    ? onMac(catalogId, deviceId, "unknown")
                    : {
                        deviceId,
                        state: "running" as const,
                        desiredState: "running" as const,
                        lastError: null,
                      }),
              ];
        if (command.type === "plugins.server.install" && !held)
          plugin.rules = {
            ...plugin.rules,
            [placeKey(plugin, deviceId)]: strictestRule(
              plugin,
              server.installations.map((row) => row.deviceId),
            ),
          };
        plugin.server = {
          ...server,
          installations,
          ...(server.secretsByDevice
            ? {
                secretsByDevice: Object.fromEntries(
                  Object.entries(server.secretsByDevice).filter(([id]) =>
                    installations.some((row) => row.deviceId === id),
                  ),
                ),
              }
            : {}),
        };
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [plugin.id] });
        return command.type === "plugins.server.uninstall"
          ? { type: command.type }
          : { type: command.type, version };
      }
      case "plugins.rename": {
        const plugin = this.#plugin(command.pluginId);
        plugin.name = command.name.trim() || "Plugin";
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [] });
        return { type: command.type };
      }
      case "plugins.server.start":
      case "plugins.server.stop": {
        const plugin = this.#plugin(command.pluginId);
        if (!plugin.server)
          throw refusal("bad_request", "This plugin has no server to start or stop.");
        const state: "running" | "stopped" =
          command.type === "plugins.server.start" ? "running" : "stopped";
        const { rows, row: target } = this.#serverInstallation(plugin, command.deviceId);
        const installations = rows.map((row) =>
          row.deviceId === target.deviceId
            ? { ...row, state, desiredState: state as "running" | "stopped", lastError: null }
            : row,
        );
        plugin.server = { ...plugin.server, installations };
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [plugin.id] });
        return { type: command.type };
      }
      case "plugins.server.secrets.set": {
        const plugin = this.#plugin(command.pluginId);
        if (!plugin.server) throw refusal("not_found", "This plugin has no server.");
        const { row: target } = this.#serverInstallation(plugin, command.deviceId);
        const names = new Set(Object.keys(command.secrets));
        const existing =
          plugin.server.secretsByDevice?.[target.deviceId] ??
          plugin.server.secrets.map((secret) => ({ ...secret }));
        const updatedSecrets = existing.map((secret) =>
          names.has(secret.name) ? { ...secret, stored: true } : secret,
        );
        const secretsByDevice = {
          ...plugin.server.secretsByDevice,
          [target.deviceId]: updatedSecrets,
        };
        plugin.server = { ...plugin.server, secretsByDevice };
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [] });
        return { type: command.type };
      }
      case "plugins.share.grant": {
        const plugin = this.#plugin(command.pluginId);
        if (!plugin.hasPage) throw refusal("conflict", "This plugin has no page to share.");
        if (plugin.share?.hostedAvailable === false)
          throw refusal("conflict", "Sign in to your Opensteer Account to share this plugin.");
        // As on the Home, sharing is one step: an app with no cloud copy is published first.
        if (!plugin.hosted?.live || plugin.hosted.status === "archived")
          await this.command({
            type: "plugins.hosted.deploy",
            pluginId: plugin.id,
            idempotencyKey: `share:${command.idempotencyKey}`,
          });
        const accessId = `00000000-0000-4000-8000-${String(++this.#shareAccessCount).padStart(12, "0")}`;
        const slug = plugin.id.replace(/^app_/u, "").slice(0, 8) || "plugin";
        const baseOrigin = plugin.hosted ? plugin.hosted.url : `https://${slug}.apps.example.test`;
        const entry = {
          accessId,
          kind: "link" as const,
          link: `${baseOrigin}/?opensteer-share=${accessId}.mock`,
          createdAt: nowIso,
          grantedBy: { kind: "person" as const },
          lastUsedAt: null,
          expiresAt: command.expiresAt ?? null,
        };
        plugin.share = {
          available: true,
          ...(plugin.share?.hostedAvailable !== undefined
            ? { hostedAvailable: plugin.share.hostedAvailable }
            : {}),
          entries: [...(plugin.share?.entries ?? []), entry],
        };
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [] });
        return {
          type: command.type,
          pluginId: plugin.id,
          shared: true,
          accessId,
          createdAt: nowIso,
          expiresAt: entry.expiresAt,
          next: "The person copies the link from this plugin's Share control in Opensteer.",
        };
      }
      case "plugins.share.revoke": {
        const plugin = this.#plugin(command.pluginId);
        const before = plugin.share?.entries ?? [];
        const entries = before.filter(
          (entry) => command.accessId !== undefined && entry.accessId !== command.accessId,
        );
        if (entries.length !== before.length) {
          plugin.share = {
            available: plugin.share?.available ?? true,
            ...(plugin.share?.hostedAvailable !== undefined
              ? { hostedAvailable: plugin.share.hostedAvailable }
              : {}),
            entries,
          };
          plugin.updatedAt = nowIso;
          this.#changed({ pluginIds: [plugin.id], viewPluginIds: [] });
        }
        return { type: command.type, revoked: before.length - entries.length };
      }
      case "plugins.hosted.exec":
        throw new Error("Live commands require a connected hosted server.");
      case "plugins.hosted.inspect": {
        const plugin = this.#plugin(command.pluginId);
        return {
          type: command.type,
          hosted: plugin.hosted ?? null,
          shared: Boolean(plugin.share?.entries.length),
        };
      }
      case "plugins.hosted.deploy": {
        if (command.previewOnly || command.fromPreview)
          throw new Error("Cloud checks require a connected publisher.");
        const plugin = this.#plugin(command.pluginId);
        const versions = this.versions(plugin);
        const active = versions.find((entry) => entry.active)?.version ?? 1;
        const version = command.version ?? active;
        if (!versions.some((entry) => entry.version === version))
          throw refusal("not_found", `Version ${version} was not found for this plugin.`);
        const suffix = plugin.id.replace(/^app_/u, "");
        const deploymentId =
          plugin.hosted?.deploymentId ??
          AppHostedDeploymentIdSchema.parse(
            /^[0-9a-f-]{36}$/u.test(suffix) ? `had_${suffix}` : `had_${crypto.randomUUID()}`,
          );
        const kind = plugin.server ? ("server" as const) : ("static" as const);
        const envKeys = new Set(plugin.hosted?.envKeys ?? []);
        for (const [key, value] of Object.entries(command.env ?? {})) {
          if (value === null) envKeys.delete(key);
          else envKeys.add(key);
        }
        const hostSlug = suffix.replaceAll("-", "").slice(0, 16) || "plugin";
        plugin.hosted = {
          deploymentId,
          kind,
          status: "live",
          url: `https://${hostSlug}abcd.apps.example.test`,
          live: { sourceVersion: version, deployedAt: nowIso },
          operation: null,
          failure: null,
          persistentData:
            kind === "server"
              ? (command.persistentData ?? plugin.hosted?.persistentData ?? false)
              : false,
          envKeys: kind === "server" ? [...envKeys].sort() : [],
          unsharedAt: null,
          cleanupAt: null,
          archivedAt: null,
          updatedAt: nowIso,
        };
        plugin.share = {
          available: true,
          hostedAvailable: true,
          entries: plugin.share?.entries ?? [],
        };
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [] });
        return { type: command.type, version, operationId: crypto.randomUUID() };
      }
      case "plugins.hosted.cancel": {
        const plugin = this.#plugin(command.pluginId);
        const remove = Boolean(command.removeIfNeverLive && !plugin.hosted?.live);
        plugin.hosted = remove
          ? null
          : plugin.hosted
            ? { ...plugin.hosted, operation: null, updatedAt: nowIso }
            : null;
        if (remove && plugin.share) {
          plugin.share = { ...plugin.share, entries: [] };
        }
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [] });
        return { type: command.type };
      }
      case "plugins.hosted.remove": {
        const plugin = this.#plugin(command.pluginId);
        plugin.hosted = null;
        if (plugin.share) plugin.share = { ...plugin.share, entries: [] };
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [] });
        return { type: command.type };
      }
      case "plugins.install": {
        const { refuses } = this.#company;
        if (refuses !== null) throw refusal("forbidden", refuses, companyNotAllowedReason);
        const source = command.source;
        const entry =
          source.kind === "catalog"
            ? this.catalog.find((candidate) => candidate.id === source.catalogId)
            : null;
        if (source.kind === "catalog" && !entry)
          throw refusal("not_found", "Catalog entry not found");
        const name = entry?.name ?? (source.kind === "catalog" ? source.catalogId : source.name);
        if (source.kind !== "catalog" && source.url.includes("broken"))
          return {
            type: command.type,
            result: {
              status: "build-error",
              message: `index.ts(12,3): ${name} declares a tool without an input schema.`,
            },
          };
        await new Promise((resolve) => setTimeout(resolve, 900));
        if (entry?.runsOn) {
          const deviceId = command.deviceId ?? mockMacBookDeviceId;
          const plugin = mockMacPlugin(entry.id, [onMac(entry.id, deviceId, "unknown")]);
          if (this.find(plugin.id)) throw refusal("conflict", "That plugin is already installed.");
          this.plugins.push(plugin);
          this.#changed();
          return { type: command.type, result: { status: "installed", pluginId: plugin.id } };
        }
        const id = this.#id("plg");
        const versionId = this.#id("ver");
        const provider = (entry?.id ?? id).split("-")[0]!;
        const needsAccount = entry ? entry.auth.length > 0 : source.kind === "openapi";
        const warnings =
          source.kind === "openapi" && source.url.includes("partial")
            ? ["GET /restricted — Unsupported authentication: legacy (oauth2)."]
            : undefined;
        const author = source.kind === "catalog" ? "catalog" : "agent";
        const fields = {
          id,
          name,
          description:
            entry?.description ?? `Made from ${source.kind === "catalog" ? name : source.url}.`,
          origin:
            source.kind === "catalog"
              ? { kind: "catalog" as const, catalogId: source.catalogId }
              : { kind: source.kind, url: source.url },
          update: source.kind === "catalog" ? ("current" as const) : null,
          activeVersion: versionId,
          versions: [{ id: versionId, createdAt: new Date().toISOString(), author } as const],
        };
        this.plugins.push({
          ...mockPlugin(fields),
          requirements: needsAccount
            ? [
                {
                  name: source.kind === "openapi" ? "service" : provider,
                  scope: source.kind === "openapi" ? "user" : "app",
                  provider,
                  providerName: name,
                  sites: [
                    source.kind === "openapi"
                      ? new URL(source.url).origin
                      : `https://api.${provider}.example`,
                  ],
                  credential: "sealed",
                  cardinality: "one",
                },
              ]
            : [],
          links: [],
          tools: [{ name: "search", description: `Search ${name}.`, readOnly: true }],
          ...(warnings ? { importWarnings: warnings } : {}),
          ...(source.kind === "openapi" ? { apiKeyOnly: true as const } : {}),
        });
        this.#changed();
        return {
          type: command.type,
          result: {
            status: "installed",
            pluginId: id,
            ...(warnings ? { warnings } : {}),
          },
        };
      }
      case "plugins.update": {
        const plugin = this.#plugin(command.pluginId);
        if (plugin.update !== "available" && plugin.update !== "sign-in")
          throw refusal("conflict", "This plugin has the newest version.");
        const id = this.#id("ver");
        // One that waited for a sign-in asks for something else than the one before.
        const asks =
          (newestFirst(plugin.versions)[0]?.asks ?? 0) + (plugin.update === "sign-in" ? 1 : 0);
        plugin.versions = [...plugin.versions, { id, createdAt: nowIso, author: "catalog", asks }];
        this.#choose(plugin, id);
        plugin.update = "current";
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [plugin.id] });
        const version = chosenVersionOf(plugin);
        return { type: command.type, version };
      }
      case "plugins.version.activate": {
        const plugin = this.#plugin(command.pluginId);
        const target = this.versions(plugin).find((entry) => entry.version === command.version)?.id;
        if (!target || !plugin.versions.some((version) => version.id === target))
          throw refusal("not_found", "That version is no longer kept.");
        this.#choose(plugin, target);
        // Held at an earlier version than the catalog last gave, it no longer updates by itself,
        // and an account linked for less than that one asks is signed in to again.
        const newest = newestFirst(plugin.versions).find(({ author }) => author === "catalog");
        if (plugin.update)
          plugin.update =
            newest?.id === target
              ? "current"
              : plugin.links.some(({ asks }) => (asks ?? 0) !== (newest?.asks ?? 0))
                ? "sign-in"
                : "available";
        plugin.updatedAt = nowIso;
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [plugin.id] });
        return { type: command.type };
      }
      case "plugins.remove": {
        const plugin = this.#plugin(command.pluginId);
        // The engine's own refusals: background work must be cleaned up first.
        if (plugin.webhooks.some((webhook) => webhook.status !== "stopped"))
          throw refusal(
            "conflict",
            "Remove this plugin's webhook subscriptions before removing the plugin.",
            "plugin-webhooks-active",
          );
        if (
          (this.#workflowRuns[plugin.id] ?? []).some((run) =>
            ["queued", "running"].includes(run.status),
          )
        )
          throw refusal(
            "conflict",
            "Stop this plugin's workflow runs before removing the plugin.",
            "plugin-workflows-active",
          );
        this.plugins = this.plugins.filter((entry) => entry.id !== command.pluginId);
        this.programmableApps.onPluginRemoved(plugin.id);
        this.#onPluginRemoved?.(plugin.id);
        this.#changed({ pluginIds: [plugin.id], viewPluginIds: [plugin.id] });
        return { type: command.type };
      }
      case "plugins.account.create": {
        const values = Object.values(command.fields);
        if (values.includes("wrong"))
          throw refusal("bad_request", "The service refused this key.", "plugin-key-rejected");
        if (values.some((value) => typeof value === "string" && value.startsWith("bad")))
          throw refusal("bad_request", "The key fields are invalid.", "plugin-key-invalid");
        const account: ConnectedAccountView = {
          id: this.#id("acc"),
          provider: command.provider,
          label: command.label ?? `${command.provider} key`,
        };
        this.accounts.push(account);
        if (command.link) this.#checkedLink(command.link, account.id);
        this.#changed();
        return { type: command.type, account };
      }
      case "plugins.account.update": {
        const account = this.accounts.find((a) => a.id === command.accountId);
        if (!account) throw new Error("Account not found");
        if (command.label !== undefined) account.label = command.label;
        if (command.description !== undefined)
          account.description = command.description || undefined;
        this.#changed();
        return { type: command.type };
      }
      case "plugins.account.remove":
        this.accounts = this.accounts.filter((account) => account.id !== command.accountId);
        for (const plugin of this.plugins)
          plugin.links = plugin.links.filter((link) => link.account !== command.accountId);
        this.#changed();
        return { type: command.type };
      case "plugins.account.link":
        this.#checkedLink(command, command.accountId);
        return { type: command.type };
      case "plugins.account.unlink": {
        const plugin = this.#plugin(command.pluginId);
        plugin.links = plugin.links.filter(
          (link) => link.requirement !== command.requirement || link.account !== command.accountId,
        );
        this.#changed();
        return { type: command.type };
      }
      case "plugins.schedule.configure": {
        const schedule = this.#plugin(command.pluginId).schedules.find(
          (entry) => entry.name === command.schedule,
        );
        if (!schedule) throw refusal("not_found", "That schedule is gone.");
        schedule.settings = {
          id: schedule.settings?.id ?? this.#id("sch"),
          enabled: command.enabled,
          nextAt: command.enabled ? new Date(Date.now() + 15 * 60_000).toISOString() : null,
          running: false,
          accountRequired: null,
        };
        this.#changed({ pluginIds: [command.pluginId], categories: ["schedules"] });
        return { type: command.type };
      }
      case "plugins.schedule.run":
        this.#changed({
          pluginIds: [command.pluginId],
          categories: ["schedules", "scheduledRuns"],
        });
        return { type: command.type };
      case "plugins.workflow.start": {
        const runId = this.#id("wfr");
        this.#workflowRuns[command.pluginId] = [
          ...(this.#workflowRuns[command.pluginId] ?? []),
          {
            id: runId,
            workflow: command.workflow,
            status: "queued",
            createdAt: new Date().toISOString(),
            failure: null,
          },
        ];
        this.#changed({ pluginIds: [command.pluginId], categories: ["workflowRuns"] });
        return { type: command.type, runId };
      }
      case "plugins.workflow.stop":
        this.#workflowRuns[command.pluginId] = (this.#workflowRuns[command.pluginId] ?? []).map(
          (run) => (run.id === command.runId ? { ...run, status: "terminated" } : run),
        );
        this.#changed({ pluginIds: [command.pluginId], categories: ["workflowRuns"] });
        return { type: command.type };
      case "plugins.webhook.setup.complete": {
        const webhook = this.#plugin(command.pluginId).webhooks.find(
          (entry) => entry.id === command.webhookId,
        );
        if (!webhook) throw refusal("not_found", "That webhook is gone.");
        if (webhook.status === "active") return { type: command.type };
        if (webhook.status !== "setup-required" || command.revision !== "mock-webhook-1")
          throw refusal("conflict", "Webhook setup changed. Open it again.");
        // The engine's own checks: a provider's secret must come with it, a generated one never.
        const setup = this.#webhookSetups.get(webhook.id);
        const state = command.state as Record<string, unknown> | null;
        const required = (setup?.stateSchema.required as string[] | undefined) ?? [];
        if (
          (setup?.secret === "provider") !== (command.secret !== undefined) ||
          typeof state !== "object" ||
          state === null ||
          required.some((field) => typeof state[field] !== "string" || state[field] === "")
        )
          throw refusal("bad_request", "The service rejected that setup.", "plugin-invalid");
        webhook.status = "active";
        this.#changed({ pluginIds: [command.pluginId], categories: ["webhooks"] });
        return { type: command.type };
      }
      case "plugins.webhook.remove": {
        const webhook = this.#plugin(command.pluginId).webhooks.find(
          (entry) => entry.id === command.webhookId,
        );
        if (!webhook) throw refusal("not_found", "That webhook is gone.");
        webhook.status = "stopping";
        this.#removingWebhooks.add(webhook.id);
        this.#changed({ pluginIds: [command.pluginId], categories: ["webhooks"] });
        return { type: command.type };
      }
      case "plugins.webhook.removal.confirm": {
        const plugin = this.#plugin(command.pluginId);
        if (!this.#removingWebhooks.has(command.webhookId))
          throw refusal("conflict", "Remove the webhook before confirming its cleanup.");
        plugin.webhooks = plugin.webhooks.filter((entry) => entry.id !== command.webhookId);
        this.#removingWebhooks.delete(command.webhookId);
        this.#changed({ pluginIds: [command.pluginId], categories: ["webhooks"] });
        return { type: command.type };
      }
      default:
        throw refusal("not_found", "That item is unavailable.");
    }
  }

  /**
   * Removes every plugin the way a person must on the Host: stop live
   * workflow runs and clean up webhooks first, through the same commands.
   */
  async removeEverything() {
    const idempotencyKey = () => this.#id("key");
    for (const plugin of this.plugins) {
      for (const live of (this.#workflowRuns[plugin.id] ?? []).filter((entry) =>
        ["queued", "running"].includes(entry.status),
      ))
        await this.command({
          type: "plugins.workflow.stop",
          idempotencyKey: idempotencyKey(),
          pluginId: plugin.id,
          runId: live.id,
        });
      for (const webhook of plugin.webhooks.filter((entry) => entry.status !== "stopped")) {
        for (const type of ["plugins.webhook.remove", "plugins.webhook.removal.confirm"] as const)
          await this.command({
            type,
            idempotencyKey: idempotencyKey(),
            pluginId: plugin.id,
            webhookId: webhook.id,
          });
      }
      await this.command({
        type: "plugins.remove",
        idempotencyKey: idempotencyKey(),
        pluginId: plugin.id,
      });
    }
  }

  /** The service confirmed a webhook's setup on its own: background work the Host publishes. */
  confirmWebhookInBackground(pluginId: string, webhookId: string) {
    const webhook = this.#plugin(pluginId).webhooks.find((entry) => entry.id === webhookId);
    if (!webhook) throw new Error(`No webhook ${webhookId}`);
    webhook.status = "active";
    this.#changed();
  }

  #checkedLink(
    input: PluginRequirementTarget & { readonly consent: PluginConsentView },
    accountId: string,
  ) {
    const review = this.review(input);
    if (review.consent.digest !== input.consent.digest)
      throw refusal(
        "conflict",
        "What this plugin asks for changed. Review it again.",
        "plugin-consent-changed",
      );
    if (
      !this.accounts.some(
        (account) => account.id === accountId && account.provider === review.requirement.provider,
      )
    )
      throw refusal("bad_request", "Account provider does not match the requirement");
    this.#link(input, accountId);
  }
}
