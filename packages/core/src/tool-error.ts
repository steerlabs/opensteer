import { z } from "zod";
import { AgentOperationEndingSchema } from "./agent-operation-endings.js";
import { OpensteerError } from "./opensteer-error.js";
import { AgentOperationIdSchema } from "./ids.js";

/**
 * A target this caller may not learn about: missing and unshared read alike. Under a grant every
 * caller reads the uniform not_found; anyone else reads this message with `code`, which stays
 * not_found unless the check knows the target exists and refuses it by rule (another task's tab).
 */
export function hiddenTarget(message: string, code: "forbidden" | "not_found" = "not_found") {
  return new OpensteerError({ code, message, reason: "target-unavailable" });
}
export const hiddenTargetMessage = "That item doesn't exist or isn't shared with you.";

export const ToolErrorSchema = z.strictObject({
  code: z.string().min(1).max(100),
  message: z.string().min(1).max(2000),
  next: z.string().max(2000).nullable(),
  /**
   * The Device an asleep or stopped refusal is about, for a caller allowed to
   * know it. Structured only: the sentence an agent reads does not change.
   */
  device: z
    .strictObject({ id: z.string().min(1).max(100), name: z.string().min(1).max(200) })
    .optional(),
  /**
   * The setting that refused it, as `AccessRefusalSchema` in the protocol reads it, so an app can
   * say so in its own words and link there. Structured only, like `device`.
   */
  access: z.record(z.string(), z.unknown()).optional(),
});
export const ToolErrorViewSchema = z.object({
  ...ToolErrorSchema.shape,
  device: z.object(ToolErrorSchema.shape.device.unwrap().shape).optional(),
});
export type ToolError = z.infer<typeof ToolErrorSchema>;
/** A refused or failed call; a connected agent's operation adds its receipt (`operationId`, …). */
export const ToolFailureSchema = z.strictObject({
  error: ToolErrorSchema,
  operationId: AgentOperationIdSchema.optional(),
  status: z.enum(["refused", "failed", "unknown"]).optional(),
  ending: AgentOperationEndingSchema.optional(),
});
export type ToolFailure = z.infer<typeof ToolFailureSchema>;
export type ToolFailureReceipt = Required<Pick<ToolFailure, "operationId">> &
  Pick<ToolFailure, "status" | "ending">;
/** Why a visible target can't be used now, in a tool failure's shape; `next` is never empty. */
export const BlockedSchema = z.strictObject({
  code: ToolErrorSchema.shape.code,
  message: ToolErrorSchema.shape.message,
  next: z.string().min(1).max(2000),
});
export type Blocked = z.infer<typeof BlockedSchema>;
/** A refused call: why, with the person's setting that refused it where one did. */
export const BlockedCallSchema = BlockedSchema.extend({ access: ToolErrorSchema.shape.access });
export type BlockedCall = z.infer<typeof BlockedCallSchema>;

export class ToolBlockedError extends Error {
  readonly blocked: BlockedCall;
  readonly receipt: ToolFailureReceipt | undefined;

  constructor(blocked: BlockedCall, receipt?: ToolFailureReceipt) {
    super(blocked.message);
    this.blocked = blocked;
    this.receipt = receipt;
  }
}
