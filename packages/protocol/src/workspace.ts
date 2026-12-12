import {
  AgentConnectionIdSchema,
  AttachmentIdSchema,
  MessageIdSchema,
  RequestIdSchema,
  RunIdSchema,
  RunnerIdSchema,
  TabIdSchema,
  ThreadIdSchema,
  TriggerIdSchema,
} from "@opensteer/core";
import { z } from "zod";

/**
 * An app lends a live Run its view. Only app vocabulary and object IDs cross
 * this boundary. No route strings, titles, draft contents or synthetic taps.
 * Tabs have opaque IDs, so they travel separately from typed references.
 */
export const workspaceItemLimit = 32;
export const WorkspaceNameSchema = z
  .string()
  .max(80)
  .regex(/^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*$/u);
const destinationId = z.union([
  RunIdSchema,
  MessageIdSchema,
  RequestIdSchema,
  TriggerIdSchema,
  RunnerIdSchema,
  AttachmentIdSchema,
  AgentConnectionIdSchema,
]);
export const WorkspaceReferenceIdSchema = z.union([ThreadIdSchema, destinationId]);
const revision = z.string().min(1).max(96);
export const WorkspaceTargetSchema = z.union([
  z.strictObject({ tabId: TabIdSchema }),
  z.strictObject({ taskId: ThreadIdSchema }),
  z.strictObject({
    referenceId: z
      .string()
      .max(64)
      .refine(
        (id) => destinationId.safeParse(id).success,
        "Expected a run, message, request, automation, computer, attachment or connection ID",
      ),
  }),
  z.strictObject({ action: WorkspaceNameSchema, revision }),
]);
export type WorkspaceTarget = z.infer<typeof WorkspaceTargetSchema>;

// A newer Host can add fields. Stripping them must never make a frame with two
// destinations choose whichever option happens to be listed first.
const WorkspaceTargetViewSchema = z.xor(
  WorkspaceTargetSchema.options.map((target) => target.strip()),
);

const position = z.strictObject({
  revision,
  screen: WorkspaceNameSchema.optional(),
  overlay: WorkspaceNameSchema.optional(),
  taskId: ThreadIdSchema.nullable(),
  tabId: TabIdSchema.nullable(),
  focusedId: WorkspaceReferenceIdSchema.optional(),
  visibleIds: z.array(z.string().min(1).max(128)).max(workspaceItemLimit).optional(),
  draft: z.boolean().optional(),
});
export const WorkspaceSnapshotSchema = position.extend({
  actions: z.array(WorkspaceNameSchema).max(workspaceItemLimit),
  /** Untrusted display text from a customized app. Never included in ambient instructions. */
  actionLabels: z.record(WorkspaceNameSchema, z.string().max(64)).optional(),
  /** Only present when the view changed after the latest utterance began. */
  atSpeech: position.optional(),
  waitingRequestIds: z.array(RequestIdSchema).max(workspaceItemLimit).optional(),
});
export type WorkspaceSnapshot = z.infer<typeof WorkspaceSnapshotSchema>;
export const WorkspaceRequestSchema = z.object({
  type: z.literal("host.workspace"),
  id: z.uuid(),
  threadId: ThreadIdSchema,
  runId: RunIdSchema,
  /** An omitted target is a fresh observation. */
  target: WorkspaceTargetViewSchema.optional(),
});
export type WorkspaceRequest = z.infer<typeof WorkspaceRequestSchema>;
export const WorkspaceStatusSchema = z.enum([
  "observed",
  "changed",
  "already-visible",
  "stale",
  "unavailable",
  "busy",
  "sent-unconfirmed",
]);
export const WorkspaceResultSchema = z.strictObject({
  status: WorkspaceStatusSchema,
  view: WorkspaceSnapshotSchema.optional(),
});
export type WorkspaceResult = z.infer<typeof WorkspaceResultSchema>;
