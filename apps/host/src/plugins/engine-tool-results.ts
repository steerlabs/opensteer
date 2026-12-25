import { BlockedCallSchema, surrogateSafeCut, type BlockedCall } from "@opensteer/core";
import { unknownPath } from "@opensteer/plugin-engine-mcp";
import { z } from "zod";
import { workspaceMcpStopReason, workspaceMcpStopResult } from "apps/mcp";
import { HostToolResultSchema, jsonBytes } from "./engine-protocol.js";

const outcome = z
  .object({ path: z.string(), ok: z.boolean(), value: z.unknown().optional() })
  .passthrough();
export const execution = z
  .object({ ok: z.literal(true), value: z.union([outcome, z.array(outcome)]) })
  .passthrough();
export type Outcome = z.infer<typeof outcome>;

/**
 * Which calls of a direct call reached a server or device tool whose answer was lost, as one
 * sentence naming each; `undefined` when none did. Only the Host's own envelope says so: a sandbox
 * tool's value is wrapped again, so it cannot claim it.
 */
export function directOutcomeUnknown(result: unknown): string | undefined {
  const parsed = z.object({ execution }).passthrough().safeParse(result);
  if (!parsed.success) return undefined;
  const { value } = parsed.data.execution;
  const calls = Array.isArray(value) ? value : [value];
  const lost = calls.flatMap((call, index) => {
    const local = call.ok ? HostToolResultSchema.safeParse(call.value) : undefined;
    return local?.success === true &&
      local.data.kind === "blocked" &&
      local.data.blocked.code === "outcome_unknown"
      ? [Array.isArray(value) ? `call ${index + 1} of ${calls.length} (${call.path})` : call.path]
      : [];
  });
  return lost.length
    ? `No answer came back from ${lost.join(" and ")}, so it may have taken effect.`
    : undefined;
}

const diagnostic = z.object({ kind: z.string(), message: z.string() }).passthrough();
const failedProgram = z
  .object({ execution: z.object({ ok: z.literal(false), error: diagnostic }).passthrough() })
  .passthrough();

/** The paths no tool answered at: each of a direct call's, or the one a program failed on. */
export function unansweredPaths(result: unknown, direct: boolean): string[] {
  if (!direct) {
    const program = failedProgram.safeParse(result).data;
    const path = program && unknownPath(program.execution.error as never);
    return path === undefined ? [] : [path];
  }
  const value = z.object({ execution }).safeParse(result).data?.execution.value ?? [];
  return (Array.isArray(value) ? value : [value]).flatMap((call) =>
    !call.ok && diagnostic.safeParse(call.error).data?.kind === "UnknownTool" ? [call.path] : [],
  );
}

/** A failed program as the setting that refused it: the call it failed on, or one it was told of. */
export function projectRefusedProgram(
  result: unknown,
  at: (path: string) => BlockedCall | undefined,
  told: readonly BlockedCall[],
) {
  const program = failedProgram.safeParse(result).data;
  if (!program) return result;
  const { error } = program.execution;
  const path = unknownPath(error as never);
  // A tool's failure reaches the program as text, which may hold the words as a JSON string.
  const says = ({ message }: BlockedCall) =>
    error.message.includes(message) || error.message.includes(JSON.stringify(message).slice(1, -1));
  const refusal =
    path === undefined ? error.kind === "ToolFailure" && told.findLast(says) : at(path);
  return refusal
    ? {
        ...program,
        execution: { ...program.execution, error: { kind: "ToolFailure", ...refusal } },
      }
    : result;
}

/** The setting that refused a program, when it ended on that. */
export const programRefusal = (result: unknown): BlockedCall | undefined => {
  const program = failedProgram.safeParse(result).data;
  if (!program) return undefined;
  const { kind: _kind, ...error } = program.execution.error;
  const refusal = BlockedCallSchema.safeParse(error).data;
  return refusal?.access && refusal;
};

/**
 * A direct call whose answers together pass `limit` bytes, with the longest ones cut to their
 * start: the calls ran, and the start shows an agent the shape a program has to filter. An answer
 * that is not cut is left as it is. Undefined when something other than the answers is too long.
 */
export function shortenDirectResult(result: unknown, limit: number): unknown {
  const parsed = z.object({ execution }).passthrough().safeParse(result);
  if (!parsed.success) return undefined;
  const { value } = parsed.data.execution;
  const calls: Outcome[] = Array.isArray(value) ? value : [value];
  const texts = calls.map((call) => (call.ok ? JSON.stringify(call.value ?? null) : ""));
  // As many answers as fit stay whole: the longest are cut first, then more of them, and only when
  // all long ones are cut do their starts get shorter.
  const whole = [...new Set(texts.map((text) => text.length))]
    .filter((length) => length > longestPreview && length <= limit)
    .sort((left, right) => right - left);
  const lengths = [...whole, ...previewLengths];
  for (const longest of lengths) {
    const start = Math.min(longest, longestPreview);
    const least = texts.reduce(
      (sum, text) => sum + (text.length <= longest ? text.length : start),
      0,
    );
    if (least > limit) continue;
    const shortened = calls.map((call, index) => {
      const text = texts[index]!;
      return text.length <= longest
        ? call
        : {
            ...call,
            value: {
              start: text.slice(0, surrogateSafeCut(text, start)),
              bytes: Buffer.byteLength(text),
            },
            shortened: true,
          };
    });
    const answer = {
      ...parsed.data,
      next: shortenedNext,
      execution: {
        ...parsed.data.execution,
        value: Array.isArray(value) ? shortened : shortened[0],
      },
    };
    if (jsonBytes(answer) <= limit) return answer;
  }
  return undefined;
}
/** Enough to read a few records' shape. */
const longestPreview = 4_000;
const previewLengths = Array.from({ length: 12 }, (_, halved) => longestPreview >> halved);
const shortenedNext =
  "Answers marked shortened are longer than a call returns, so only their start is here. The calls ran: never repeat a write to read the rest. For a read, ask for less, or filter it in a program.";

/** The direct backend envelopes its values before handing them to the engine. */
export function projectDirectPluginTools(
  result: unknown,
  blockedAt?: (path: string) => BlockedCall | undefined,
) {
  const parsed = z.object({ execution }).passthrough().safeParse(result);
  if (!parsed.success) return result;
  let kind: "blocked" | "mcp" | undefined;
  const project = (call: Outcome): Outcome => {
    const blocked = call.ok ? undefined : blockedAt?.(call.path);
    if (blocked) {
      kind ??= "blocked";
      return {
        path: call.path,
        ok: false,
        error: blocked,
        ...("callLog" in call ? { callLog: call.callLog } : {}),
      };
    }
    if (!call.ok) return call;
    const local = HostToolResultSchema.safeParse(call.value);
    if (!local.success) return call;
    const { value: _value, ...rest } = call;
    switch (local.data.kind) {
      case "value": {
        const reason = workspaceMcpStopReason(local.data.value);
        return reason
          ? { ...rest, ok: false, value: workspaceMcpStopResult(reason) }
          : { ...rest, value: local.data.value };
      }
      case "blocked":
        kind ??= "blocked";
        return { ...rest, ok: false, error: local.data.blocked };
      case "mcp": {
        kind = "mcp";
        const reason = workspaceMcpStopReason(local.data.result);
        const mcp = reason ? workspaceMcpStopResult(reason) : local.data.result;
        return { ...rest, ok: mcp.isError !== true, mcp };
      }
    }
  };
  const body = parsed.data.execution;
  const value = Array.isArray(body.value) ? body.value.map(project) : project(body.value);
  return {
    ...parsed.data,
    execution: { ...body, value },
    ...(Array.isArray(value)
      ? {
          successCount: value.filter((item) => item.ok).length,
          failureCount: value.filter((item) => !item.ok).length,
        }
      : {}),
    ...(kind ? { hostPresentation: kind } : {}),
  };
}
