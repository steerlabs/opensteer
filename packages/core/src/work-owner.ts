import { z } from "zod";
import {
  AgentConnectionIdSchema,
  ThreadIdSchema,
  type AgentConnectionId,
  type ThreadId,
} from "./ids.js";

/**
 * Who work in a browser, on a device or in a plugin is done for: a task, or a connected agent
 * working directly, which has no task.
 */
export const WorkOwnerSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("task"), threadId: ThreadIdSchema }),
  z.strictObject({ kind: z.literal("agent"), connectionId: AgentConnectionIdSchema }),
]);
export type WorkOwner = z.infer<typeof WorkOwnerSchema>;
export const WorkOwnerViewSchema = z.discriminatedUnion("kind", [
  z.object(WorkOwnerSchema.options[0].shape),
  z.object(WorkOwnerSchema.options[1].shape),
]);

/** One string per owner, for maps and identity keys: `task:<threadId>` or `agent:<connectionId>`. */
export type WorkOwnerKey = `task:${ThreadId}` | `agent:${AgentConnectionId}`;
export function workOwnerKey(owner: WorkOwner): WorkOwnerKey {
  return owner.kind === "task" ? `task:${owner.threadId}` : `agent:${owner.connectionId}`;
}

/** The one comparison of two owners: whether the same task or the same agent does the work. */
export function sameOwner(a: WorkOwner, b: WorkOwner): boolean {
  return workOwnerKey(a) === workOwnerKey(b);
}

/**
 * Where a Request came from, as its readers place it and navigate to it: a task (its Run,
 * Trigger Occurrence or Watch, or the Home asking inside a task), a connected agent working
 * directly (kind "agent", as in `WorkOwner`), or the Home itself with no task. Derived by `requestOrigin`, never stored.
 */
export type RequestOrigin =
  | { readonly kind: "task"; readonly threadId: ThreadId }
  | { readonly kind: "agent"; readonly connectionId: AgentConnectionId }
  | { readonly kind: "home" };

/**
 * The one reading of a Request's origin fields. A connection's ask never has a task (the Request
 * invariants hold it), so the connection is read first. `originatingConnectionId` is absent from a
 * Runner's own Requests and from Requests kept in older events: absent reads as none.
 */
export function requestOrigin(request: {
  readonly originatingThreadId: ThreadId | null;
  readonly originatingConnectionId?: AgentConnectionId | null | undefined;
}): RequestOrigin {
  if (request.originatingConnectionId)
    return { kind: "agent", connectionId: request.originatingConnectionId };
  if (request.originatingThreadId) return { kind: "task", threadId: request.originatingThreadId };
  return { kind: "home" };
}
