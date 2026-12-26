import { z } from "zod";
import { GivenByCompanySchema } from "./company.js";
import {
  AccessDecisionSchema,
  AgentGrantSchema,
  DevicePermissionStateSchema,
  MacPluginAppSchema,
  MacPluginPermissionSchema,
  PluginAccountIdSchema,
  PluginIconRefSchema,
  PluginIdSchema,
  AppAccessIdSchema,
  AppAccessViewSchema,
  AppHostedDeploymentIdSchema,
  AppHostedCommandSchema,
  AppHostedExecSchema,
  AppHostedExecResultSchema,
  AppHostedEnvPatchSchema,
  AppHostedHealthSchema,
  AppReuseReleaseSchema,
  AppHostedViewSchema,
  AppMcpPathSchema,
  AppNameSchema,
  AppServerPrepareSchema,
  AppStateSchema,
  DeviceIdSchema,
  IsoDateTimeSchema,
  ThreadAccessModeSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import {
  LocalMcpLaunchSchema,
  LocalMcpSecretViewSchema,
  LocalMcpSecretValuesSchema,
  localMcpMaxSecrets,
} from "@opensteer/integration-core/local-mcp";
import { AccessPluginViewSchema } from "./access.js";
import { PluginPagePathSchema } from "./phone-layout.js";
import { PluginSignInServiceSchema } from "./plugin-oauth.js";

/**
 * The person's side of plugins on a personal Host. Every read and command here
 * is answered by the Host for its owner.
 * A read sends what its first screen shows and pages the rest by cursor, so a
 * phone on a weak link never waits for a whole list; the catalog is never part
 * of attach.
 */
export const pluginsInstalledPageMax = 50;
export const pluginCatalogPageMax = 50;
export const pluginRunsMax = 50;
export const pluginScheduleApprovalsPageMax = 10;
export const PluginResourceCategorySchema = z.enum([
  "scheduledRuns",
  "workflowRuns",
  "webhooks",
  "webhookSources",
  "schedules",
]);
export type PluginResourceCategory = z.infer<typeof PluginResourceCategorySchema>;
export const PluginChangeSchema = z.object({
  categories: z.array(PluginResourceCategorySchema).min(1).max(5).optional(),
  /** Every plugin whose record (`plugins.get`, `plugins.installed.list`) changed. */
  pluginIds: z.array(z.string().min(1).max(200)).max(500).optional(),
  /**
   * Plugins whose served page (content, version or server state) changed and should reload.
   * Omitted when only records changed.
   */
  viewPluginIds: z.array(z.string().min(1).max(200)).max(500).optional(),
  /**
   * Plugins that said their data changed (`ctx.opensteer.changed()`, an MCP `list_changed`). It
   * carries nothing: a view that reads that plugin's data reads it again. Records and pages stay.
   */
  dataPluginIds: z.array(z.string().min(1).max(200)).max(500).optional(),
});
export type PluginChange = z.infer<typeof PluginChangeSchema>;
/** One page of a plugin's skills or versions after the detail's first few. */
export const pluginDetailPageMax = 50;
/** How many skills and versions the detail carries; the rest page. */
export const pluginDetailPreview = { skills: 5, versions: 5 } as const;
/** The most bytes of a declared icon the Host reads. */
export const pluginIconMaxBytes = 32 * 1_024;
/** The most bytes of an icon the Host serves, after drawing it as a small WebP. */
export const pluginIconImageMaxBytes = 24 * 1_024;
/** The most icons one `plugins.icons.get` reads: a page of rows, well inside one engine reply. */
export const pluginIconsMaxRefs = 30;

const text = (max: number) => z.string().max(max);
export { PluginIconRefSchema, PluginIdSchema };
const name = z.string().min(1).max(240);
const idempotencyKey = z.string().trim().min(1).max(255);
const json = z.json();
const jsonObject = z.record(z.string(), z.json());

/** Who wrote one version of a plugin. */
export const PluginAuthorSchema = z.enum(["catalog", "agent"]);
export type PluginAuthor = z.infer<typeof PluginAuthorSchema>;
export const PluginScopeSchema = z.enum(["app", "user"]);
export const PluginPlatformSchema = z.enum(["macos", "windows", "linux"]);
export type PluginPlatform = z.infer<typeof PluginPlatformSchema>;

/**
 * The plugin engine starts on demand. `idle` costs nothing and starts on the
 * next read; `starting` can take a few seconds on a first open.
 */
export const PluginEngineStatusSchema = z.enum(["idle", "starting", "ready", "unavailable"]);
export type PluginEngineStatus = z.infer<typeof PluginEngineStatusSchema>;
export const PluginEngineStateViewSchema = z.object({
  status: PluginEngineStatusSchema,
  reason: text(500).optional(),
  unavailable: z
    .object({
      code: z.enum(["unsupported-system", "missing-runtime"]),
      minimumMacOS: text(32).optional(),
    })
    .optional(),
});
export type PluginEngineStateView = z.infer<typeof PluginEngineStateViewSchema>;

/** An icon as the Host draws it: a small WebP, never a plugin's own SVG or raster. */
export const PluginIconImageSchema = z
  .string()
  .max(64 + Math.ceil(pluginIconImageMaxBytes / 3) * 4)
  .regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/u);
/** Drawn on a light tile in both themes; null when it has none. See `plugins.icons.get`. */
const iconRef = PluginIconRefSchema.nullable();

/**
 * How an account a plugin asks for stands. `consent-needs-review`: what the plugin asks changed
 * since the person linked it.
 */
export const PluginAccountReadinessSchema = z.enum([
  "required-but-missing",
  "consent-needs-review",
  "usable",
]);

/** A plugin on one computer. */
export const PluginInstallationViewSchema = z.object({
  deviceId: DeviceIdSchema,
  /** The computer's own name. */
  name,
  version: z.number().int().positive(),
  /** `offline`: that computer is not connected. An `app` that is on is `running` between calls too. */
  state: AppStateSchema,
  desiredState: z.enum(["running", "stopped"]),
  /** Why it failed or needs repair. */
  lastError: text(2_000).nullable(),
  /**
   * The version chosen for the plugin, later or earlier, when this computer could not take it, and
   * why, for a person to read. `version` goes on working there. It is tried again by itself.
   */
  refusal: z.object({ version: z.number().int().positive(), reason: text(2_000) }).nullable(),
  /**
   * Each macOS permission the plugin's own app asks for, and what the app last said of it on that
   * Mac: `requestable`, so off, until it said anything there, and `unknown` while a Mac that never
   * said is offline. Empty for a plugin that asks for none.
   */
  permissions: z
    .array(z.object({ permission: MacPluginPermissionSchema, state: DevicePermissionStateSchema }))
    .max(16),
  /** The chat channel that runs through it here, such as `imessage`, and ends when it is removed. */
  channel: z.string().min(1).max(64).nullable(),
});
export type PluginInstallationView = z.infer<typeof PluginInstallationViewSchema>;

/** What a plugin runs on a computer; a plugin without one runs in the Home. */
export const PluginServerViewSchema = z.object({
  /**
   * `start`: the Home starts a program that serves a page or MCP on a port. `launch`: the Home
   * launches an MCP server over stdio. `attach`: an MCP server already running at an address.
   * `app`: a signed Mac app from the catalog, open only while it is used; it has no Start or Stop.
   */
  kind: z.enum(["start", "launch", "attach", "app"]),
  /** The Mac app an `app` is, as macOS lists it; null for every other kind. */
  app: MacPluginAppSchema.nullable(),
  /** The systems it runs on; null when it does not say. */
  platforms: z.array(PluginPlatformSchema).nullable(),
  /** Whether it can be on several computers at once. */
  multiple: z.boolean(),
  installations: z.array(PluginInstallationViewSchema),
  /** Declared secrets, which `plugins.server.secrets.list` reads and the person sets. */
  secretCount: z.number().int().nonnegative(),
});
export type PluginServerView = z.infer<typeof PluginServerViewSchema>;

/** Where a plugin came from. Somebody may have changed it since, which `author` says. */
export const PluginOriginViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("catalog"), catalogId: name }),
  /** Made from an address: an MCP server, an OpenAPI document or a GraphQL API. */
  z.object({ kind: z.enum(["mcp", "openapi", "graphql"]), url: z.string().max(2_048).nullable() }),
  z.object({ kind: z.literal("agent") }),
]);
export type PluginOriginView = z.infer<typeof PluginOriginViewSchema>;

/**
 * How a plugin from the catalog stands with its newest release there. `current`: it has it, or gets
 * it by itself. `available`: somebody changed this plugin or went back to an older version, so it
 * waits for the person. `sign-in`: the release needs an account linked again; the version it has
 * keeps working until the person takes it. `plugins.update` takes a waiting one. `failed`: the
 * release does not build, and the version it has keeps working. What one computer could not take is
 * that installation's `refusal`.
 */
export const PluginUpdateStateSchema = z.enum(["current", "available", "sign-in", "failed"]);
export type PluginUpdateState = z.infer<typeof PluginUpdateStateSchema>;

/** One account a plugin asks for, and whether it has one it may use. */
export const PluginAccountNeedViewSchema = z.object({
  requirement: name,
  scope: PluginScopeSchema,
  providerName: name,
  readiness: PluginAccountReadinessSchema,
});
export type PluginAccountNeedView = z.infer<typeof PluginAccountNeedViewSchema>;

/**
 * A plugin as every list shows it and as its page begins. All of it is the Home's own record, read
 * without the plugin engine, so a list never waits for the engine and never starts it.
 */
export const PluginSummaryViewSchema = z.object({
  id: PluginIdSchema,
  name,
  /** What agents type after `tools.`; its icon's name where it has no image. */
  slug: name,
  description: text(1_000).nullable(),
  iconRef,
  origin: PluginOriginViewSchema,
  /** Who wrote the version it runs. */
  author: PluginAuthorSchema,
  company: GivenByCompanySchema.optional(),
  /** Why nothing of it runs now, whatever `decision` was saved, as a finished sentence. */
  refused: text(500).optional(),
  /** The version that works, as `plugins.version.activate` names it; null while none has built. */
  version: z.number().int().positive().nullable(),
  /**
   * The version it was last put on, by an update or by the person. A computer that is away, or that
   * refused it, goes on with the one it has, so `version` may still be another.
   */
  chosenVersion: z.number().int().positive().nullable(),
  /**
   * What agents may do with it now: the one answer everywhere it works, or null where its computers
   * or accounts differ.
   */
  decision: AccessDecisionSchema.nullable(),
  /** The accounts it asks for. */
  accounts: z.array(PluginAccountNeedViewSchema).max(50),
  /** What it runs on a computer; null when the Home runs it. */
  server: PluginServerViewSchema.nullable(),
  /** Null for a plugin the catalog does not update. */
  update: PluginUpdateStateSchema.nullable(),
  /** Whether its active version serves a page, opened through `plugins.page.view`. */
  hasPage: z.boolean(),
  /** Whether anyone with a link may open its page now. */
  shared: z.boolean(),
  /** The task that published it; null when the person did or that task is gone. */
  taskId: ThreadIdSchema.nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type PluginSummaryView = z.infer<typeof PluginSummaryViewSchema>;

/**
 * The mark a plugin wears where it has no image of its own, as `integrationMark` names it. Every
 * screen that shows a plugin asks this, so it looks the same on each.
 */
export function pluginMark({ origin, slug }: Pick<PluginSummaryView, "origin" | "slug">): string {
  return origin.kind === "catalog" ? origin.catalogId : slug;
}

const pageCursor = z.string().min(1).max(2_048);
/**
 * Which installed plugins a list shows: those with a page (the Apps page), those on one computer, by
 * name, or one by ID.
 */
export const PluginsInstalledFilterSchema = z.strictObject({
  hasPage: z.boolean().optional(),
  deviceId: DeviceIdSchema.optional(),
  query: z.string().trim().min(1).max(200).optional(),
  pluginId: PluginIdSchema.optional(),
});
export type PluginsInstalledFilter = z.infer<typeof PluginsInstalledFilterSchema>;
export const PluginsInstalledViewSchema = z.object({
  /** Why plugins the Home runs itself can't work here, when they can't. The list never waits for it. */
  engine: PluginEngineStateViewSchema,
  plugins: z.array(PluginSummaryViewSchema).max(pluginsInstalledPageMax),
  /** `plugins.installed.page` continues from here; null on the last page. */
  cursor: pageCursor.nullable(),
});
export type PluginsInstalledView = z.infer<typeof PluginsInstalledViewSchema>;

/** What a person agrees to when linking an account to one plugin requirement. */
export const PluginConsentViewSchema = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  /** Sites the credential may be sent to; empty means the plugin did not declare any. */
  sites: z.array(text(2048)).max(100),
  /** `sealed`: plugin code holds a handle only the declared sites can redeem. */
  credential: z.enum(["sealed", "value"]),
});
export type PluginConsentView = z.infer<typeof PluginConsentViewSchema>;
const PluginConsentInputSchema = z.strictObject({
  digest: PluginConsentViewSchema.shape.digest,
  sites: PluginConsentViewSchema.shape.sites,
  credential: PluginConsentViewSchema.shape.credential,
});

export const ConnectedAccountViewSchema = z.object({
  description: text(500).optional(),
  /** Last identity reported by this account's provider checks, separate from its editable label. */
  identity: text(240).optional(),
  id: name,
  provider: name,
  label: text(240),
  /** The company signs in with it. */
  company: GivenByCompanySchema.optional(),
});
export type ConnectedAccountView = z.infer<typeof ConnectedAccountViewSchema>;
/** A saved account as Connected accounts lists it: whose it is and every plugin it serves. */
export const PluginAccountViewSchema = ConnectedAccountViewSchema.extend({
  providerName: name,
  links: z.array(z.object({ pluginId: PluginIdSchema, pluginName: name })).max(50),
});
export type PluginAccountView = z.infer<typeof PluginAccountViewSchema>;

const signInTarget = z.object({
  pluginId: PluginIdSchema,
  requirement: name,
  scope: PluginScopeSchema,
});
/** An app the person registered at a service themselves, used there instead of Opensteer's. */
export const PluginOwnAppViewSchema = z.object({
  id: name,
  service: PluginSignInServiceSchema,
  clientId: text(2_048),
  /** An installed plugin that signs in with it, to replace its codes through; absent for none. */
  target: signInTarget.optional(),
});
export type PluginOwnAppView = z.infer<typeof PluginOwnAppViewSchema>;
/** One service, the installed plugins that sign in to it, and one of them to set it up through. */
export const PluginSignInViewSchema = z.object({
  service: PluginSignInServiceSchema,
  plugins: z
    .array(z.object({ pluginId: PluginIdSchema, pluginName: name }))
    .min(1)
    .max(100),
  target: signInTarget,
});
export type PluginSignInView = z.infer<typeof PluginSignInViewSchema>;

export const PluginRequirementViewSchema = z.object({
  readiness: PluginAccountReadinessSchema,
  name,
  scope: PluginScopeSchema,
  provider: name,
  providerName: name,
  cardinality: z.enum(["one", "many"]),
  /** What linking would agree to now; null while no version is active. */
  consent: PluginConsentViewSchema.nullable(),
  links: z
    .array(
      z.object({
        account: ConnectedAccountViewSchema,
        /** False when the plugin's declaration changed since the person reviewed this link. */
        current: z.boolean(),
      }),
    )
    .max(50),
});
export type PluginRequirementView = z.infer<typeof PluginRequirementViewSchema>;

export const PluginSkillViewSchema = z.object({ name, description: text(2_000) });
export type PluginSkillView = z.infer<typeof PluginSkillViewSchema>;
export const PluginVersionViewSchema = z.object({
  /** The number `plugins.version.activate` takes. */
  version: z.number().int().positive(),
  id: name,
  createdAt: IsoDateTimeSchema.nullable(),
  active: z.boolean(),
  author: PluginAuthorSchema,
});
export type PluginVersionView = z.infer<typeof PluginVersionViewSchema>;

export const PluginScheduleTimingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("interval"), milliseconds: z.number().int().positive() }),
  z.object({ kind: z.literal("cron"), expression: text(200), timezone: text(100) }),
]);
export const PluginScheduleViewSchema = z.object({
  name,
  tool: name,
  timing: PluginScheduleTimingSchema,
  /** The person's saved settings; null until they turn it on once. */
  settings: z
    .object({
      id: name,
      enabled: z.boolean(),
      nextAt: IsoDateTimeSchema.nullable(),
      running: z.boolean(),
      /** The requirement it needs an account for; runs are skipped until one is linked. */
      accountRequired: text(240).nullable(),
    })
    .nullable(),
});
export type PluginScheduleView = z.infer<typeof PluginScheduleViewSchema>;

export const PluginWorkflowViewSchema = z.object({
  name,
  description: text(2_000).nullable(),
  /** The JSON Schema of what starting it takes. */
  inputSchema: jsonObject,
});
export type PluginWorkflowView = z.infer<typeof PluginWorkflowViewSchema>;

export const PluginWebhookViewSchema = z.object({
  id: name,
  name,
  status: z.enum(["pending", "setup-required", "active", "stopping", "disabled", "stopped"]),
  failure: z.enum(["register", "unregister"]).nullable(),
  account: name,
  createdAt: IsoDateTimeSchema.nullable(),
});
export type PluginWebhookView = z.infer<typeof PluginWebhookViewSchema>;

/** A declared server secret: its name and label and whether a value is stored, never the value. */
export const PluginServerSecretViewSchema = LocalMcpSecretViewSchema.extend({
  stored: z.boolean(),
});
export type PluginServerSecretView = z.infer<typeof PluginServerSecretViewSchema>;

/** One plugin with everything its page shows, in one read. */
export const InstalledPluginViewSchema = z.object({
  plugin: PluginSummaryViewSchema,
  /** Its rules, where it works, and the tools they can name. `access.set` changes them. */
  access: AccessPluginViewSchema,
  requirements: z.array(PluginRequirementViewSchema).max(50),
  importWarnings: z.array(text(1_000)).optional(),
  /** The first skills by name; `plugins.skills.list` pages all of them. */
  skills: z.array(PluginSkillViewSchema).max(pluginDetailPreview.skills).nullable(),
  skillCount: z.number().int().nonnegative(),
  /** The newest versions; `plugins.versions.list` pages every kept one. */
  versions: z.array(PluginVersionViewSchema).max(pluginDetailPreview.versions),
  versionCount: z.number().int().nonnegative(),
  schedules: z.array(PluginScheduleViewSchema).max(50),
  workflows: z.array(PluginWorkflowViewSchema).max(50).nullable(),
  webhooks: z.array(PluginWebhookViewSchema).max(50),
  /** Why its webhooks can't receive events here, such as no public address. */
  webhookUnavailable: text(500).nullable(),
  /** Why its schedules, webhooks and workflows can't run now. */
  backgroundUnavailable: text(500).nullable(),
  /** The plugin's own page, opened through `plugins.page.view`; null when it has none. */
  page: z
    .object({
      reference: z.object({ kind: z.literal("plugin"), pluginId: PluginIdSchema }),
      /** Why the page cannot be opened from here yet. */
      unavailable: text(500).nullable(),
    })
    .nullable(),
  /** Who other than the person may open its page; null when it has no page. Links are the person's alone. */
  share: AppAccessViewSchema.nullable(),
  /** Its copy in Opensteer's cloud; null when it was never published there. */
  hosted: AppHostedViewSchema.nullable(),
});
export type InstalledPluginView = z.infer<typeof InstalledPluginViewSchema>;

export const PluginCatalogEntryViewSchema = z.object({
  id: name,
  name,
  description: text(1_000),
  iconRef,
  /** How an account is connected: an API key or a sign-in. */
  auth: z
    .array(z.object({ method: name, kind: z.enum(["secrets", "oauth2"]), label: text(240) }))
    .max(8),
  /** What a plugin that runs on a computer needs there; null for one the Home runs itself. */
  runsOn: z
    .object({
      platforms: z.array(PluginPlatformSchema).min(1),
      minimumOS: text(32),
      /** What it needs the person's OK for in macOS. */
      permissions: z.array(MacPluginPermissionSchema).max(16),
      downloadBytes: z.number().int().positive(),
    })
    .nullable(),
  /** The plugin this entry is installed as; null while it is not. */
  pluginId: PluginIdSchema.nullable(),
  /** One it gives is there whether or not the catalog can be read. */
  company: GivenByCompanySchema.optional(),
});
export type PluginCatalogEntryView = z.infer<typeof PluginCatalogEntryViewSchema>;
export const PluginCatalogPageViewSchema = z.object({
  items: z.array(PluginCatalogEntryViewSchema).max(pluginCatalogPageMax),
  /** Null on the last page. A cursor stops working once the catalog changes. */
  cursor: z.string().max(2_048).nullable(),
  /**
   * Whether the Host could read the catalog. `unavailable`: it can't be reached
   * right now, `items` holds only the company's plugins and those the Home
   * carries itself, and asking again later may list it.
   */
  catalog: z.enum(["listed", "unavailable"]),
});
export type PluginCatalogPageView = z.infer<typeof PluginCatalogPageViewSchema>;
export const PluginCatalogPageInputSchema = z.strictObject({
  search: text(200).optional(),
  cursor: z.string().min(1).max(2_048).optional(),
  limit: z.number().int().min(1).max(pluginCatalogPageMax).optional(),
});

export const PluginTargetInputSchema = z.strictObject({
  pluginId: PluginIdSchema,
  requirement: name,
  scope: PluginScopeSchema,
});
export type PluginRequirementTarget = z.infer<typeof PluginTargetInputSchema>;
export const PluginLinkProposalSchema = PluginTargetInputSchema.extend({
  type: z.literal("plugins.account.link"),
  idempotencyKey,
});

export const PluginWebhookProposalSchema = z.strictObject({
  type: z.literal("plugins.webhook.setup.complete"),
  idempotencyKey,
  pluginId: PluginIdSchema,
  webhookId: name,
});

/** One account field an API-key method asks for. */
export const PluginAccountFieldViewSchema = z.object({
  name,
  title: text(240),
  description: text(1_000).nullable(),
  type: z.enum(["string", "number", "integer", "boolean"]),
  choices: z
    .array(z.union([text(240), z.number(), z.boolean()]))
    .max(100)
    .nullable(),
  required: z.boolean(),
  /** Shown as typed; every other field is masked. */
  plain: z.boolean(),
});
export type PluginAccountFieldView = z.infer<typeof PluginAccountFieldViewSchema>;

/** Everything the connect-account screen shows, in one read. */
export const PluginAccountReviewViewSchema = z.object({
  plugin: z.object({
    id: PluginIdSchema,
    name,
    author: PluginAuthorSchema,
    iconRef,
  }),
  requirement: PluginRequirementViewSchema.omit({ consent: true, links: true, readiness: true }),
  consent: PluginConsentViewSchema,
  methods: z
    .array(
      z.object({
        method: name,
        label: text(240),
        fields: z.array(PluginAccountFieldViewSchema).max(32),
      }),
    )
    .max(8),
  /** Whether it can also be connected by signing in at the provider. */
  signIn: z.boolean(),
  /** Saved accounts of this provider the person can link instead. */
  accounts: z.array(ConnectedAccountViewSchema).max(100),
  linked: z.array(name).max(50),
  /** Of those linked, the ones to review again because the plugin changed what it asks for. */
  stale: z.array(name).max(50),
});
export type PluginAccountReviewView = z.infer<typeof PluginAccountReviewViewSchema>;

export const PluginScheduledRunViewSchema = z.object({
  id: name,
  schedule: name,
  status: z.enum([
    "running",
    "awaiting-approval",
    "ready",
    "succeeded",
    "failed",
    "denied",
    "cancelled",
    "expired",
    "interrupted",
  ]),
  scheduledAt: IsoDateTimeSchema.nullable(),
  expiresAt: IsoDateTimeSchema.nullable(),
  failure: text(1_000).nullable(),
  /** The exact call waiting for approval. */
  approval: z.object({ tool: name, arguments: json }).nullable(),
});
export type PluginScheduledRunView = z.infer<typeof PluginScheduledRunViewSchema>;

/**
 * What a run that ended `stale` says, for people and agents: the plugin changed after the work was
 * saved, and what to do about it. A scheduled run never started. A workflow run may have finished
 * earlier steps, which stay done, so the text says to check them first.
 */
export const pluginStaleRunText = {
  schedule:
    "Not run because the plugin changed after this was saved; approve it again when it next asks.",
  workflow:
    "Stopped because the plugin changed after this was started. Steps it had already finished stay done; check them, then start it again.",
} as const;

export const PluginWorkflowRunViewSchema = z.object({
  id: name,
  workflow: name,
  status: z.enum([
    "queued",
    "running",
    "waiting",
    "paused",
    "waitingForPause",
    "complete",
    "errored",
    "terminated",
  ]),
  createdAt: text(64),
  failure: text(1_000).nullable(),
});
export type PluginWorkflowRunView = z.infer<typeof PluginWorkflowRunViewSchema>;

export const PluginWebhookSetupViewSchema = z.object({
  /** Why it can't receive events here, such as no public address. */
  unavailable: text(500).nullable(),
  step: z.enum(["configure", "remove", "done"]),
  webhook: PluginWebhookViewSchema,
  callbackUrl: z.string().max(2_048),
  instructions: text(8_000).nullable(),
  revision: text(200).nullable(),
  stateSchema: jsonObject.nullable(),
  /** A secret Opensteer generated for the person to paste at the provider; shown only during setup. */
  signingSecret: text(1_000).nullable(),
});
export type PluginWebhookSetupView = z.infer<typeof PluginWebhookSetupViewSchema>;

const callReason = text(4_000);
/**
 * What one plugin tool call answers, a read and a write alike: `completed` with the tool's value;
 * `refused` (with the refusal's code) or `failed` with the reason; `unknown` when it may have taken
 * effect (nothing retries it; read before acting again); `pending` while it still runs or waits
 * for the person (call again with the same idempotencyKey for its outcome). A server tool's value
 * is its structuredContent, or its content when it has none.
 */
export const PluginCallResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed"), value: json }),
  z.object({ status: z.literal("refused"), code: z.string().min(1).max(100), reason: callReason }),
  z.object({ status: z.literal("failed"), reason: callReason }),
  z.object({ status: z.literal("unknown"), reason: callReason }),
  z.object({ status: z.literal("pending"), reason: callReason }),
]);
export type PluginCallResult = z.infer<typeof PluginCallResultSchema>;

export const pluginReads = {
  "plugins.call": {
    input: z.strictObject({
      pluginId: PluginIdSchema,
      version: z.number().int().positive().optional(),
      /**
       * The computer whose installation answers, at the version there. Needed for a plugin that is on
       * several: without it the call is refused with their names.
       */
      deviceId: DeviceIdSchema.optional(),
      tool: z.string().min(1).max(240),
      input: jsonObject,
      idempotencyKey,
      /**
       * Call it only if it is a read tool (`readOnly`, an MCP tool's `readOnlyHint`) of a plugin
       * that is on: any other is `refused` before it runs, with code `not_read_only`,
       * `plugin_off` for a plugin that is not set to Allow, or `tool_off` for a tool the person
       * does not allow. Nobody acts in such a call, so the plugin's limits hold and nothing it
       * calls in turn may write. A phone layout's sidebar asks this.
       */
      readOnly: z.literal(true).optional(),
    }),
    /** The version that answered, and the call's result. */
    output: z.object({
      version: z.number().int().positive(),
      result: PluginCallResultSchema,
    }),
  },
  "task.preview": {
    input: z.union([
      z.strictObject({
        threadId: ThreadIdSchema,
        port: z.number().int().min(1024).max(65535),
        path: PluginPagePathSchema,
        theme: z.enum(["light", "dark"]),
      }),
      z.strictObject({ close: PluginIdSchema }),
    ]),
    output: z.union([
      z.object({ id: PluginIdSchema, entryUrl: z.url().max(4096) }),
      z.object({ waiting: z.literal(true) }),
      z.object({ closed: z.literal(true) }),
    ]),
  },
  "plugins.page.view": {
    input: z.strictObject({
      pluginId: PluginIdSchema,
      theme: z.enum(["light", "dark"]),
      /** Opens the page at this path (and query) instead of its root. */
      path: PluginPagePathSchema.optional(),
    }),
    output: z.object({
      path: z.string().min(1).max(4096),
      entryUrl: z.url().max(4096).optional(),
      title: name.optional(),
    }),
  },
  "plugins.installed.list": {
    input: PluginsInstalledFilterSchema,
    output: PluginsInstalledViewSchema,
  },
  /** The next page of the same filtered list; a cursor holds its filter. */
  "plugins.installed.page": {
    input: PluginsInstalledFilterSchema.extend({ cursor: pageCursor }),
    output: z.object({
      plugins: z.array(PluginSummaryViewSchema).max(pluginsInstalledPageMax),
      cursor: pageCursor.nullable(),
    }),
  },
  "plugins.get": {
    input: z.strictObject({ pluginId: PluginIdSchema }),
    output: InstalledPluginViewSchema,
  },
  /** The cloud copy's recent logs. */
  "plugins.hosted.logs": {
    input: z.strictObject({ pluginId: PluginIdSchema }),
    output: z.object({
      pluginId: PluginIdSchema,
      deploymentId: AppHostedDeploymentIdSchema,
      logs: z.string().max(128 * 1_024),
      truncated: z.boolean(),
    }),
  },
  /** What the plugin's server part declares as secrets, and which have values; never a value. */
  "plugins.server.secrets.list": {
    input: z.strictObject({ pluginId: PluginIdSchema, deviceId: DeviceIdSchema.optional() }),
    output: z.object({
      secrets: z.array(PluginServerSecretViewSchema).max(localMcpMaxSecrets),
    }),
  },
  "plugins.skills.list": {
    input: z.strictObject({ pluginId: PluginIdSchema, cursor: pageCursor.optional() }),
    output: z.object({
      skills: z.array(PluginSkillViewSchema).max(pluginDetailPageMax),
      cursor: pageCursor.nullable(),
    }),
  },
  "plugins.versions.list": {
    input: z.strictObject({ pluginId: PluginIdSchema, cursor: pageCursor.optional() }),
    output: z.object({
      versions: z.array(PluginVersionViewSchema).max(pluginDetailPageMax),
      cursor: pageCursor.nullable(),
    }),
  },
  "plugins.catalog.list": {
    input: PluginCatalogPageInputSchema,
    output: PluginCatalogPageViewSchema,
  },
  "plugins.catalog.get": {
    input: z.strictObject({ catalogId: name }),
    output: PluginCatalogEntryViewSchema,
  },
  /** The images these refs name; a ref the Host can't serve now is left out. */
  "plugins.icons.get": {
    input: z.strictObject({
      refs: z.array(PluginIconRefSchema).min(1).max(pluginIconsMaxRefs),
    }),
    output: z.object({
      icons: z
        .array(z.object({ ref: PluginIconRefSchema, image: PluginIconImageSchema }))
        .max(pluginIconsMaxRefs),
    }),
  },
  "plugins.accounts.list": {
    input: z.strictObject({}),
    output: z.object({
      accounts: z.array(PluginAccountViewSchema).max(500),
      /** The person's own sign-in apps, one per service. */
      ownApps: z.array(PluginOwnAppViewSchema).max(100),
      /** The services installed plugins sign in to that take an app of the person's own. */
      signIns: z.array(PluginSignInViewSchema).max(500),
    }),
  },
  "plugins.account.review": {
    input: PluginTargetInputSchema,
    output: PluginAccountReviewViewSchema,
  },
  "plugins.schedule.runs": {
    input: z.strictObject({
      pluginId: PluginIdSchema,
      pending: z.boolean().optional(),
      cursor: pageCursor.optional(),
    }),
    output: z.object({
      pending: z.array(PluginScheduledRunViewSchema).max(pluginScheduleApprovalsPageMax).optional(),
      cursor: pageCursor.nullable().optional(),
      runs: z.array(PluginScheduledRunViewSchema).max(pluginRunsMax),
    }),
  },
  "plugins.workflow.runs": {
    input: z.strictObject({
      pluginId: PluginIdSchema,
      workflow: name.optional(),
      runIds: z.array(name).min(1).max(pluginRunsMax).optional(),
      cursor: z.string().min(1).max(512).optional(),
    }),
    output: z.object({
      runs: z.array(PluginWorkflowRunViewSchema).max(pluginRunsMax),
      cursor: z.string().max(512).nullable(),
    }),
  },
  "plugins.webhook.setup.get": {
    input: z.strictObject({ pluginId: PluginIdSchema, webhookId: name }),
    output: PluginWebhookSetupViewSchema,
  },
} as const;

export const PluginInstallSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("catalog"), catalogId: name }),
  z.strictObject({
    kind: z.enum(["mcp", "openapi", "graphql"]),
    url: z.url({ protocol: /^https?$/u }).max(2_048),
    name: z.string().trim().min(1).max(120),
  }),
]);
const accountFieldValue = z.union([z.string().max(16_384), z.number(), z.boolean()]);
const pluginSourcePath = z.string().min(1).max(4096);
const serverPlacement = { targetDeviceId: DeviceIdSchema };
const pluginPublishParts = z
  .strictObject({
    sandbox: z.strictObject({ path: pluginSourcePath }).optional(),
    /** An `.html` or `.htm` path is one page; any other path is a folder holding `index.html`. */
    pages: z.strictObject({ path: pluginSourcePath }).optional(),
    server: z
      .discriminatedUnion("kind", [
        z.strictObject({
          ...serverPlacement,
          kind: z.literal("start"),
          source: pluginSourcePath,
          sourceOnTarget: z.literal(true).optional(),
          start: z.string().min(1).max(16_384),
          prepare: AppServerPrepareSchema.optional(),
          mcpPath: AppMcpPathSchema.optional(),
          page: z.boolean(),
        }),
        z.strictObject({
          ...serverPlacement,
          kind: z.literal("launch"),
          platforms: z.array(PluginPlatformSchema).min(1).optional(),
          source: pluginSourcePath.optional(),
          launch: LocalMcpLaunchSchema.options[0]
            .omit({ pluginId: true, packageDigest: true, type: true })
            .partial({ args: true, cwd: true, env: true }),
        }),
        z.strictObject({
          ...serverPlacement,
          kind: z.literal("attach"),
          platforms: z.array(PluginPlatformSchema).min(1).optional(),
          url: LocalMcpLaunchSchema.options[1].shape.url,
        }),
      ])
      .optional(),
  })
  .refine(({ sandbox, pages, server }) => Boolean(sandbox || pages || server), {
    message: "Choose at least one part to publish.",
  });

/** The whole grant, as it is sent: one that leaves a list out gives what that means. */
const pluginConnection = z.strictObject({
  grant: AgentGrantSchema,
  accessMode: ThreadAccessModeSchema,
});

export const PluginCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("plugins.publish"),
    idempotencyKey,
    pluginId: PluginIdSchema.optional(),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("The version your files were made from. Refused if another is active by now."),
    name: AppNameSchema,
    parts: pluginPublishParts,
    pageSource: z.enum(["sandbox", "pages", "server"]).optional(),
    connection: pluginConnection.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal("plugins.connection.set"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    connection: pluginConnection.nullable(),
  }),
  z.strictObject({
    type: z.literal("plugins.install"),
    idempotencyKey,
    source: PluginInstallSourceSchema,
    deviceId: DeviceIdSchema.optional().describe(
      "The computer a catalog plugin with runsOn goes on. Left out, the only one it can.",
    ),
  }),
  /** Takes the catalog's newest release, over a changed version or one held for a sign-in. */
  z.strictObject({ type: z.literal("plugins.update"), idempotencyKey, pluginId: PluginIdSchema }),
  z.strictObject({
    type: z.literal("plugins.version.activate"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    version: z.number().int().positive(),
  }),
  z.strictObject({ type: z.literal("plugins.remove"), idempotencyKey, pluginId: PluginIdSchema }),
  z.strictObject({
    type: z.literal("plugins.rename"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    name: AppNameSchema,
  }),
  /** Anyone with the link may open the plugin's page. The result never carries the link. */
  z.strictObject({
    type: z.literal("plugins.share.grant"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    kind: z.literal("link").describe("Anyone who has the link may open the page."),
    expiresAt: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("When the link stops working. Left out, it works until it is turned off."),
  }),
  z.strictObject({
    type: z.literal("plugins.share.revoke"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    accessId: AppAccessIdSchema.optional().describe(
      "The one entry to end. Left out, every entry ends and the page is private.",
    ),
  }),
  /** New values for some of the server part's declared secrets; the rest keep theirs. */
  z.strictObject({
    type: z.literal("plugins.server.secrets.set"),
    idempotencyKey,
    deviceId: DeviceIdSchema.optional(),
    pluginId: PluginIdSchema,
    secrets: LocalMcpSecretValuesSchema,
  }),
  z.strictObject({
    type: z.literal("plugins.server.start"),
    idempotencyKey,
    deviceId: DeviceIdSchema.optional(),
    pluginId: PluginIdSchema,
  }),
  z.strictObject({
    type: z.literal("plugins.server.stop"),
    idempotencyKey,
    deviceId: DeviceIdSchema.optional(),
    pluginId: PluginIdSchema,
  }),
  z.strictObject({
    type: z.literal("plugins.server.install"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    deviceId: DeviceIdSchema,
  }),
  z.strictObject({
    type: z.literal("plugins.server.uninstall"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    deviceId: DeviceIdSchema,
  }),
  AppHostedExecSchema.extend({
    type: z.literal("plugins.hosted.exec"),
    idempotencyKey,
    pluginId: PluginIdSchema,
  }),
  z.strictObject({
    type: z.literal("plugins.hosted.inspect"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    operationId: z.uuid().optional().describe("Check the exact operation returned by deploy."),
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(15000)
      .optional()
      .describe("Wait up to this long for the named publish. Unknown is not success."),
    logs: z
      .boolean()
      .optional()
      .describe(
        "Include bounded private logs and a diagnostic check without waking a stopped server.",
      ),
    previewVersion: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Validate this local version and compute its release digest privately without uploading.",
      ),
  }),
  /**
   * Publishes one exact version to Opensteer's cloud. The command answers once the attempt is
   * recorded and handed to the service; the cloud carries on, and the plugin's hosted state says
   * how it ends. A replay of the same key is the same attempt and is never sent twice.
   */
  z.strictObject({
    type: z.literal("plugins.hosted.deploy"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    version: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("The version to publish. Left out, the active version."),
    expectedSourceSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional()
      .describe("Refuse if the files differ from the private preview."),
    previewOnly: AppHostedCommandSchema.optional().describe(
      "Privately build and test a server without publishing. Run this check against the isolated server at $PORT. No live settings, disk or external network.",
    ),
    fromPreview: z
      .uuid()
      .optional()
      .describe(
        "Publish the exact server image tested by this successful preview operation. Include the same version.",
      ),
    reuse: AppReuseReleaseSchema.optional().describe(
      "Use inspect's current release ID to restart or previous ID to roll back. Include version and expectedCurrentId. Keeps current settings and data.",
    ),
    persistentData: z
      .boolean()
      .optional()
      .describe("Mount a persistent volume at ./data so files written there survive redeploys."),
    env: AppHostedEnvPatchSchema.optional().describe(
      "Changes to the hosted container's environment variables: a value sets a key, null removes it, and keys left out keep their saved values.",
    ),
  }),
  /** Stops the publish in flight; links keep serving the live copy. */
  z.strictObject({
    type: z.literal("plugins.hosted.cancel"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    removeIfNeverLive: z
      .boolean()
      .optional()
      .describe("Remove the cloud record too when nothing has ever gone live."),
  }),
  /** Removes the cloud copy and ends its links. */
  z.strictObject({
    type: z.literal("plugins.hosted.remove"),
    idempotencyKey,
    pluginId: PluginIdSchema,
  }),
  /** Saves an API key as a connected account and, with `link`, links it as reviewed. */
  z.strictObject({
    type: z.literal("plugins.account.create"),
    idempotencyKey,
    provider: name,
    method: name,
    fields: z.record(z.string().min(1).max(240), accountFieldValue),
    label: z.string().trim().min(1).max(120).optional(),
    link: PluginTargetInputSchema.extend({ consent: PluginConsentInputSchema }).optional(),
  }),
  z
    .strictObject({
      type: z.literal("plugins.account.update"),
      idempotencyKey,
      accountId: PluginAccountIdSchema,
      label: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().max(500).nullable().optional(),
    })
    .refine(
      (c) => c.label !== undefined || c.description !== undefined,
      "Enter a name or description.",
    ),
  z.strictObject({ type: z.literal("plugins.account.remove"), idempotencyKey, accountId: name }),
  PluginLinkProposalSchema.extend({
    accountId: name,
    consent: PluginConsentInputSchema,
  }),
  z.strictObject({
    type: z.literal("plugins.account.unlink"),
    idempotencyKey,
    ...PluginTargetInputSchema.shape,
    accountId: name,
  }),
  z.strictObject({
    type: z.literal("plugins.schedule.configure"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    schedule: name,
    enabled: z.boolean(),
  }),
  /** Runs a declared schedule once now, outside its timing. */
  z.strictObject({
    type: z.literal("plugins.schedule.run"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    schedule: name,
    scheduleId: name,
  }),
  z.strictObject({
    type: z.literal("plugins.workflow.start"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    workflow: name,
    input: json,
  }),
  z.strictObject({
    type: z.literal("plugins.workflow.stop"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    runId: name,
  }),
  z.strictObject({
    type: z.literal("plugins.webhook.remove"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    webhookId: name,
  }),
  z.strictObject({
    type: z.literal("plugins.webhook.removal.confirm"),
    idempotencyKey,
    pluginId: PluginIdSchema,
    webhookId: name,
  }),
  PluginWebhookProposalSchema.extend({
    revision: name,
    state: json,
    secret: z.string().min(1).max(4_096).optional(),
  }),
]);
export type PluginCommand = z.infer<typeof PluginCommandSchema>;

export const PluginCommandResultSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("plugins.publish"),
    pluginId: PluginIdSchema,
    version: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("plugins.install"),
    result: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("installed"),
        pluginId: PluginIdSchema,
        warnings: z.array(text(1_000)).optional(),
      }),
      /** No version became active; the message says what to fix. */
      z.object({ status: z.literal("build-error"), message: text(4_000) }),
    ]),
  }),
  z.object({ type: z.literal("plugins.update"), version: z.number().int().positive() }),
  z.object({ type: z.literal("plugins.version.activate") }),
  z.object({ type: z.literal("plugins.connection.set") }),
  z.object({ type: z.literal("plugins.remove") }),
  z.object({ type: z.literal("plugins.rename") }),
  /** That the page is shared, which entry, when and until when; never the link. */
  z.object({
    type: z.literal("plugins.share.grant"),
    pluginId: PluginIdSchema,
    shared: z.literal(true),
    accessId: AppAccessIdSchema,
    createdAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }).nullable(),
    next: z.string().max(200),
  }),
  z.object({ type: z.literal("plugins.share.revoke"), revoked: z.number().int().min(0) }),
  z.object({ type: z.literal("plugins.server.secrets.set") }),
  z.object({ type: z.literal("plugins.server.start") }),
  z.object({ type: z.literal("plugins.server.stop") }),
  z.object({ type: z.literal("plugins.server.install"), version: z.number().int().positive() }),
  z.object({ type: z.literal("plugins.server.uninstall") }),
  AppHostedExecResultSchema.extend({ type: z.literal("plugins.hosted.exec") }),
  z.object({
    type: z.literal("plugins.hosted.inspect"),
    hosted: AppHostedViewSchema.nullable(),
    shared: z.boolean().nullable().describe("Null when a private preview skipped the cloud read."),
    liveOperationId: z.uuid().optional(),
    pendingOperationId: z.uuid().optional(),
    operation: z
      .object({
        id: z.uuid(),
        state: z.enum([
          "unknown",
          "preparing",
          "queued",
          "building",
          "starting",
          "checking",
          "cancelled",
          "succeeded",
          "failed",
        ]),
        live: z.boolean(),
        previewOnly: z.boolean().optional(),
        terminal: z.boolean(),
        message: z.string().optional(),
      })
      .optional(),
    diagnostics: z
      .object({ health: AppHostedHealthSchema, logs: z.string().max(8192), truncated: z.boolean() })
      .optional(),
    preview: z
      .object({
        version: z.number(),
        kind: z.enum(["server", "static"]),
        sourceSha256: z.string(),
        archiveBytes: z.number(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("plugins.hosted.deploy"),
    version: z.number().int().positive(),
    /** The attempt's operation ID, as the cloud knows it. */
    operationId: z.uuid(),
  }),
  z.object({ type: z.literal("plugins.hosted.cancel") }),
  z.object({ type: z.literal("plugins.hosted.remove") }),
  z.object({ type: z.literal("plugins.account.create"), account: ConnectedAccountViewSchema }),
  z.object({ type: z.literal("plugins.account.update") }),
  z.object({ type: z.literal("plugins.account.remove") }),
  z.object({ type: z.literal("plugins.account.link") }),
  z.object({ type: z.literal("plugins.account.unlink") }),
  z.object({ type: z.literal("plugins.schedule.configure") }),
  z.object({ type: z.literal("plugins.schedule.run") }),
  z.object({ type: z.literal("plugins.workflow.start"), runId: name }),
  z.object({ type: z.literal("plugins.workflow.stop") }),
  z.object({ type: z.literal("plugins.webhook.setup.complete") }),
  z.object({ type: z.literal("plugins.webhook.remove") }),
  z.object({ type: z.literal("plugins.webhook.removal.confirm") }),
]);
export type PluginCommandResult = z.infer<typeof PluginCommandResultSchema>;
