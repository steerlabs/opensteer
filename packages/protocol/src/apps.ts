import { TaskRuntimeFenceSchema } from "./runner-identity.js";
import {
  AppIdSchema,
  AppServerPrepareSchema,
  RunnerIdSchema,
  ThreadIdSchema,
} from "@opensteer/core";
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
  packageSource: z.strictObject({ token: z.string().min(1).max(8192) }).optional(),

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
  port: z.number().int().min(1024).max(65535).optional(),
  reason: z
    .enum(["port_in_use", "termination_unknown", "data_removal_failed", "preview_offline"])
    .optional(),
  error: z.string().max(2_000).optional(),
  logTail: z.string().max(16_384).optional(),
});

export type RunnerAppResult = z.infer<typeof RunnerAppResultSchema>;
export const appTunnelMaxFrameBytes = 64 * 1_024;

import { AppHostedDeploymentIdSchema, AppIdSchema as PublishedAppIdSchema } from "@opensteer/core";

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
    removeData: z.literal(true).optional(),
  }),
  z.strictObject({ ...request, type: z.literal("host.app.cancel"), appId: PublishedAppIdSchema }),
  // A person's task preview has no launch spec, folder, or choice of host.
  z.strictObject({
    ...request,
    type: z.literal("host.app.preview"),
    threadId: ThreadIdSchema,
    appId: PublishedAppIdSchema,
    generation,
    port: z.number().int().min(1024).max(65535),
    ticket: z.string().min(1).max(200),
  }),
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
/** Where a granted link is found: never in a result, only the person's own read of the plugin. */
export const appShareNext =
  "The person copies the link from this plugin's Share control in Opensteer.";
/** A hosted backing's latest logs, as the plugin's own read returns them. */
export const AppHostedLogsResultSchema = z.object({
  appId: AppIdSchema,
  deploymentId: AppHostedDeploymentIdSchema,
  logs: z.string().max(128 * 1_024),
  truncated: z.boolean(),
});
export type AppHostedLogsResult = z.infer<typeof AppHostedLogsResultSchema>;
