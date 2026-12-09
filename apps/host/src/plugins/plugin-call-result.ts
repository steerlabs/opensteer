import type { PluginCallResult } from "@opensteer/protocol";
import { z } from "zod";

const failedReason = "The plugin call failed.";
const pendingReason =
  "The call is still running or waits for the person. Call again with the same idempotencyKey to read its outcome.";
const unknownReason =
  "The call may have taken effect. Check current state with a safe read before trying again.";
const failed = (reason = failedReason): PluginCallResult => ({
  status: "failed",
  reason: reason.slice(0, 4_000),
});

const error = z.object({ code: z.string().min(1).optional(), message: z.string().min(1) });
const text = z.object({ type: z.literal("text"), text: z.string().min(1) });
const mcp = z.object({
  content: z.array(z.unknown()).optional(),
  structuredContent: z.json().optional(),
  isError: z.boolean().optional(),
});
const engine = z.object({
  status: z.string(),
  execution: z
    .object({ ok: z.boolean(), value: z.unknown().optional(), error: z.unknown().optional() })
    .optional(),
});
const outcome = z.object({
  ok: z.boolean(),
  value: z.json().optional(),
  error: z.unknown().optional(),
  mcp: z.unknown().optional(),
});

/** A refusal carries the code it came with; `outcome_unknown` is no refusal but unknown. */
function notCompleted(cause: unknown): PluginCallResult {
  const parsed = error.safeParse(cause);
  if (!parsed.success) return failed();
  const { code, message } = parsed.data;
  const reason = message.slice(0, 4_000);
  if (code === "outcome_unknown") return { status: "unknown", reason };
  return code ? { status: "refused", code, reason } : failed(reason);
}

/** A server tool's value is its structuredContent, or its content when it has none. */
function mcpAnswer(result: z.infer<typeof mcp>): PluginCallResult {
  if (result.isError !== true)
    return {
      status: "completed",
      value:
        result.structuredContent ??
        z
          .json()
          .catch(null)
          .parse(result.content ?? null),
    };
  const declared = z.object({ error }).safeParse(result.structuredContent);
  if (declared.success) return notCompleted(declared.data.error);
  const said = result.content?.map((block) => text.safeParse(block)).find(({ success }) => success);
  return notCompleted(said?.data && { message: said.data.text });
}

/**
 * One tool call's answer as the plugin engine (a sandbox tool) or a server part (MCP) gave it.
 * An owner call makes exactly one call, so the engine's value holds one outcome.
 */
export function pluginCallAnswer(answer: unknown): PluginCallResult {
  const fromEngine = engine.safeParse(answer);
  if (!fromEngine.success) {
    const fromServer = mcp.safeParse(answer);
    return fromServer.success ? mcpAnswer(fromServer.data) : failed();
  }
  const { status, execution } = fromEngine.data;
  if (status === "approval-required" || status === "input-required")
    return { status: "pending", reason: pendingReason };
  if (status !== "completed" || !execution) return failed();
  if (!execution.ok) return notCompleted(execution.error);
  const call = outcome.safeParse(execution.value);
  if (!call.success) return failed();
  const local = call.data.mcp === undefined ? undefined : mcp.safeParse(call.data.mcp);
  if (local?.success) return mcpAnswer(local.data);
  if (!call.data.ok) return notCompleted(call.data.error);
  return { status: "completed", value: call.data.value ?? null };
}

/**
 * An owner write's answer, read from its execution row. A write the Home lost contact with, or
 * that was interrupted, may have taken effect: it stays unknown.
 */
export function pluginCallReceipt(row: {
  readonly state: string;
  readonly contactLostAt: Date | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly reason: string | null;
}): PluginCallResult {
  if (row.contactLostAt || row.state === "interrupted")
    return { status: "unknown", reason: (row.reason ?? unknownReason).slice(0, 4_000) };
  if (row.state === "completed" || row.state === "failed") {
    const answer = row.result?.data === undefined ? undefined : pluginCallAnswer(row.result.data);
    // The Home settled it failed: its answer never reads as completed.
    if (row.state === "failed" && (!answer || answer.status === "completed"))
      return failed(row.reason ?? undefined);
    return answer ?? { status: "completed", value: null };
  }
  if (row.state === "cancelled" || row.state === "expired") return failed(row.reason ?? undefined);
  return { status: "pending", reason: pendingReason };
}
