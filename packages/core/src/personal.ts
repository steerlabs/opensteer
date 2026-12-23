import { z } from "zod";
import { IdleCompactionPolicySchema } from "./idle-compaction.js";
import { UsageLimitRecoveryPolicySchema } from "./usage-limit-recovery.js";
import {
  DeploymentIdSchema,
  RunnerIdSchema,
  SequenceSchema,
  ThreadIdSchema,
  UserIdSchema,
} from "./ids.js";

/** An absolute folder on one computer: Agent home, or an app server's folder inside it. */
export const ComputerFolderSchema = z.strictObject({
  computerId: RunnerIdSchema,
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (path) =>
        !path.includes("\0") &&
        (path.startsWith("/") ||
          /^[A-Za-z]:[\\/]/u.test(path) ||
          /^\\\\[^\\]+\\[^\\]+/u.test(path)),
      "Folder path must be absolute",
    ),
});
export type ComputerFolder = z.infer<typeof ComputerFolderSchema>;
export const PersonalSettingsSchema = z.strictObject({
  aiSetup: z.enum(["due", "done"]),
  idleCompactionPolicy: IdleCompactionPolicySchema.optional(),
  usageLimitRecovery: UsageLimitRecoveryPolicySchema.optional(),
  ownerId: UserIdSchema,
  agentHome: ComputerFolderSchema,
  voiceThreadId: ThreadIdSchema.nullable(),
  /**
   * The plugin the Home installed for each default it ships, by key (`suggestions`), which
   * clients find it by. The entry stays when the person removes the plugin.
   */
  defaultPlugins: z.record(z.string().min(1).max(64), z.string().min(1).max(240)).optional(),
});
export type PersonalSettings = z.infer<typeof PersonalSettingsSchema>;
export const DeploymentResumeCursorSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  apiVersion: z.number().int().positive(),
  afterSequence: SequenceSchema,
});
export type DeploymentResumeCursor = z.infer<typeof DeploymentResumeCursorSchema>;
