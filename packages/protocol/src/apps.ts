import { TaskRuntimeFenceSchema } from "./runner-identity.js";
import { AppIdSchema, AppServerPrepareSchema, RunnerIdSchema } from "@opensteer/core";
import { z } from "zod";
import { ComputerFolderSchema } from "@opensteer/core";

export const appServerPreparationTimeoutMs = 30_000;
export const appServerPreparedStartTimeoutMs = 75_000;

export const AppRuntimeSpecSchema = z.strictObject({
  appId: AppIdSchema,
  version: z.number().int().positive(),
  /** The server's folder, which the Runner refuses unless it resolves inside `agentHome`. */
  folder: ComputerFolderSchema,
  agentHome: ComputerFolderSchema,
  targetRunnerId: RunnerIdSchema.optional(),
  snapshotDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  packageSource: z.strictObject({ url: z.url(), token: z.string().min(1).max(8192) }).optional(),

  command: z.string().min(1).max(16_384),
  prepare: AppServerPrepareSchema.optional(),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  port: z.number().int().min(49152).max(65535),
});
export type AppRuntimeSpec = z.infer<typeof AppRuntimeSpecSchema>;

export const RunnerAppResultSchema = z.strictObject({
  type: z.literal("runner.app.result"),
  requestId: z.uuid(),
  appId: AppIdSchema,
  fence: TaskRuntimeFenceSchema,
  ok: z.boolean(),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  port: z.number().int().min(49152).max(65535).optional(),
  reason: z.enum(["port_in_use", "termination_unknown"]).optional(),
  error: z.string().max(2_000).optional(),
  logTail: z.string().max(16_384).optional(),
});

export type RunnerAppResult = z.infer<typeof RunnerAppResultSchema>;
export const appTunnelMaxFrameBytes = 64 * 1_024;

import {
  AppAccessIdSchema,
  AppApiGrantAccessSchema,
  AppHostedDeploymentIdSchema,
  AppHostedEnvPatchSchema,
  AppHostedViewSchema,
  AppServerSchema,
  AppSchema,
  AppUiSlotSchema,
  AppVersionSummarySchema,
  AppIdSchema as PublishedAppIdSchema,
  AppNameSchema,
  UiSurfaceBindingSchema,
} from "@opensteer/core";

const request = { requestId: z.uuid(), fence: TaskRuntimeFenceSchema };
const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const HostAppRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...request, type: z.literal("host.app.start"), spec: AppRuntimeSpecSchema }),
  z.strictObject({
    ...request,
    type: z.literal("host.app.connect"),
    spec: AppRuntimeSpecSchema,
    ticket: z.string().min(1).max(200),
  }),
  z.strictObject({
    ...request,
    type: z.literal("host.app.stop"),
    appId: PublishedAppIdSchema,
    generation,
    removePrepared: z.literal(true).optional(),
  }),
  z.strictObject({ ...request, type: z.literal("host.app.cancel"), appId: PublishedAppIdSchema }),
]);
export type HostAppRequest = z.infer<typeof HostAppRequestSchema>;
export const HostAppsSyncSchema = z.strictObject({
  ...request,
  type: z.literal("host.apps.sync"),
  apps: z
    .array(
      z.strictObject({ spec: AppRuntimeSpecSchema, desiredState: z.enum(["running", "stopped"]) }),
    )
    .max(500),
});
export type HostAppsSync = z.infer<typeof HostAppsSyncSchema>;
export const RunnerAppStateSchema = z.strictObject({
  type: z.literal("runner.app.state"),
  fence: TaskRuntimeFenceSchema,
  appId: AppIdSchema,
  version: z.number().int().positive(),
  generation,
  state: z.enum(["running", "stopped", "failed"]),
  error: z.string().max(2000).optional(),
});
export type RunnerAppState = z.infer<typeof RunnerAppStateSchema>;

export const RunnerAppsSyncResultSchema = z.strictObject({
  ...request,
  type: z.literal("runner.apps.sync.result"),
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
});
export type RunnerAppsSyncResult = z.infer<typeof RunnerAppsSyncResultSchema>;
const appCommand = { idempotencyKey: z.string().min(1).max(255), appId: AppIdSchema };
export const AppCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...appCommand, type: z.literal("app.rename"), name: AppNameSchema }),
  z.strictObject({ ...appCommand, type: z.literal("app.start") }),
  z.strictObject({ ...appCommand, type: z.literal("app.stop") }),
  z.strictObject({ ...appCommand, type: z.literal("app.delete") }),
  z.strictObject({
    ...appCommand,
    type: z.literal("app.access.grant"),
    kind: z.literal("link").describe("Anyone who has the link may open the app."),
    expiresAt: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("When the link stops working. Left out, it works until it is turned off."),
  }),
  z.strictObject({
    ...appCommand,
    type: z.literal("app.access.revoke"),
    accessId: AppAccessIdSchema.optional().describe(
      "The one entry to end. Left out, every entry ends and the app is private.",
    ),
  }),
  z.strictObject({
    ...appCommand,
    type: z.literal("app.host.deploy"),
    persistentData: z
      .boolean()
      .optional()
      .describe("Mount a persistent volume at ./data so files written there survive redeploys."),
    env: AppHostedEnvPatchSchema.optional().describe(
      "Changes to the hosted cloud container's environment variables: a value sets a key, null removes it, and keys left out keep their saved values.",
    ),
  }),
  z.strictObject({
    ...appCommand,
    type: z.literal("app.host.cancel"),
    removeIfNeverLive: z
      .boolean()
      .optional()
      .describe("Remove the cloud record immediately if nothing has ever gone live yet."),
  }),
  z.strictObject({ ...appCommand, type: z.literal("app.host.remove") }),
]);
export type AppCommand = z.infer<typeof AppCommandSchema>;
export const AppViewSchema = z.object({
  ...AppSchema.shape,
  server: z.object(AppServerSchema.shape).nullable(),
  hosted: AppHostedViewSchema.nullable().optional(),
});
/** Where a granted link is found: never in a result, only the person's own read of the app. */
export const appShareNext =
  "The person copies the link from this app's Share control in Opensteer.";
/**
 * What a grant answers, to the person and to every agent alike: that the app is shared, which
 * entry, when and until when. Never the link: a link in a result would be in a transcript, a
 * Request's outcome and a continuation, where others could find it.
 */
export const AppAccessGrantedSchema = z.object({
  type: z.literal("app.access.grant"),
  appId: AppIdSchema,
  shared: z.literal(true),
  accessId: AppAccessIdSchema,
  createdAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  next: z.string().max(200),
});
export type AppAccessGranted = z.infer<typeof AppAccessGrantedSchema>;
export const AppCommandResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("app.rename"), app: AppViewSchema }),
  z.object({ type: z.literal("app.start"), app: AppViewSchema }),
  z.object({ type: z.literal("app.stop"), app: AppViewSchema }),
  z.object({ type: z.literal("app.delete"), appId: AppIdSchema, deleted: z.literal(true) }),
  AppAccessGrantedSchema,
  z.object({
    type: z.literal("app.access.revoke"),
    appId: AppIdSchema,
    revoked: z.number().int().min(0),
  }),
  z.object({ type: z.literal("app.host.deploy"), app: AppViewSchema }),
  z.object({ type: z.literal("app.host.cancel"), app: AppViewSchema }),
  z.object({ type: z.literal("app.host.remove"), app: AppViewSchema }),
]);
export type AppCommandResult = z.infer<typeof AppCommandResultSchema>;
export const AppHostedLogsResultSchema = z.object({
  appId: AppIdSchema,
  deploymentId: AppHostedDeploymentIdSchema,
  logs: z.string().max(128 * 1_024),
  truncated: z.boolean(),
});
export type AppHostedLogsResult = z.infer<typeof AppHostedLogsResultSchema>;
export const AppsListInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(200).optional(),
});
export const AppsListResultSchema = z.object({ apps: z.array(AppViewSchema).max(500) });
export const AppsVersionsInputSchema = z.strictObject({ appId: AppIdSchema });
export const AppsVersionsResultSchema = z.object({
  versions: z.array(AppVersionSummarySchema).max(200),
});
export const AppApiGrantInputSchema = z.strictObject({
  appId: AppIdSchema,
  version: z.number().int().positive(),
  access: AppApiGrantAccessSchema,
});
export const AppApiRevokeInputSchema = z.strictObject({
  appId: AppIdSchema,
  version: z.number().int().positive().optional(),
});
export const AppRollbackInputSchema = z.strictObject({
  appId: AppIdSchema,
  version: z.number().int().positive(),
});
export const UiSurfacesListResultSchema = z.object({
  surfaces: z.array(UiSurfaceBindingSchema).max(16),
});
export const UiSurfaceBindInputSchema = z.strictObject({
  slot: AppUiSlotSchema,
  appId: AppIdSchema,
});
export const UiSurfaceResetInputSchema = z.strictObject({
  slot: AppUiSlotSchema,
});
export const HostAppsChangedSchema = z.object({
  type: z.literal("host.apps.changed"),
  /** Every app whose record (`apps.get`, `apps.list`) changed. */
  appIds: z.array(AppIdSchema).max(500),
  /**
   * Apps whose served view (content, version, runtime state, or API access) changed and should
   * reload. Omitted by older Hosts, which clients treat as `appIds`.
   */
  viewAppIds: z.array(AppIdSchema).max(500).optional(),
  /**
   * Whether bound UI surfaces (`apps.surfaces.list`) may have changed. Omitted by older Hosts,
   * which clients treat as true.
   */
  surfacesChanged: z.boolean().optional(),
});
