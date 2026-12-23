import { z } from "zod";
import {
  AgentConnectionIdSchema,
  PendingRequestViewSchema,
  TaskPurposeSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import { DurableWindowSchema } from "./client.js";

/** What released apps read for the number that waits. The Home sends the number and no entries. */

/**
 * Where a Needs-you entry takes the person: the task it rolls up to (its own, or the one above
 * that handed its work out), the connected agent that asked, or the Home, which answers in place.
 */
export const NeedsYouNavigationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("task"),
    threadId: ThreadIdSchema,
    purpose: TaskPurposeSchema,
    title: z.string().min(1).max(240),
  }),
  z.object({ kind: z.literal("agent"), connectionId: AgentConnectionIdSchema }),
  z.object({ kind: z.literal("home") }),
]);
export type NeedsYouNavigation = z.infer<typeof NeedsYouNavigationSchema>;
export const NeedsYouRequestEntrySchema = z.object({
  kind: z.literal("request"),
  request: PendingRequestViewSchema,
  navigation: NeedsYouNavigationSchema,
});
export const NeedsYouEntrySchema = z.discriminatedUnion("kind", [NeedsYouRequestEntrySchema]);
export type NeedsYouEntry = z.infer<typeof NeedsYouEntrySchema>;
export const NeedsYouPageSchema = z.object({
  count: z.number().int().nonnegative(),
  entries: z.array(NeedsYouEntrySchema).max(50),
  window: z.lazy(() => DurableWindowSchema),
});
export type NeedsYouPage = z.infer<typeof NeedsYouPageSchema>;
