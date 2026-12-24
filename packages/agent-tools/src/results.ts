/** A refused or failed call, as its caller should read it. */
export interface AgentToolFailure {
  readonly access?: ToolError["access"];
  readonly computerId?: string | undefined;
  /** What the device refused: "apps", "files", "commands", "agents", "plugins" or "browser". */
  readonly capability?: string | undefined;
  readonly code: string;
  readonly message: string;
  /** What to do about it, naming the tool and parameter. */
  readonly next?: string | null | undefined;
  readonly reason?: string | undefined;
  readonly retryable?: boolean;
  /** The Device an asleep or stopped refusal is about, when the caller may know it. */
  readonly device?: { readonly id: string; readonly name: string } | undefined;
}

export {
  ToolErrorSchema,
  ToolFailureSchema,
  type ToolError,
  type ToolFailure,
} from "@opensteer/core";
import { hiddenTargetMessage, type ToolError, type ToolFailureReceipt } from "@opensteer/core";
import { accessRequestCall } from "./tools/access.js";
import { agentTools } from "./tools/index.js";
const legacyErrorCodes = new Map<string, string>([
  ["bad_request", "invalid_input"],
  ["validation", "invalid_input"],
  ["forbidden", "access_denied"],
  ["unauthorized", "access_denied"],
  ["internal", "internal_error"],
  ["runner_offline", "computer_offline"],
  ["device-offline", "computer_offline"],
  ["computer-offline", "computer_offline"],
  ["device-asleep", "computer_asleep"],
  ["computer-asleep", "computer_asleep"],
  ["device-stopped", "computer_stopped"],
  ["computer-stopped", "computer_stopped"],
  ["outcome-unknown", "outcome_unknown"],
]);
const classifiedErrorCodes = new Map<string, string>([
  ["device-offline", "computer_offline"],
  ["computer-offline", "computer_offline"],
  ["device-asleep", "computer_asleep"],
  ["computer-asleep", "computer_asleep"],
  ["device-stopped", "computer_stopped"],
  ["computer-stopped", "computer_stopped"],
  ["outcome-unknown", "outcome_unknown"],
  ["outcome_unknown", "outcome_unknown"],
  ["port_in_use", "port_in_use"],
  ["port-in-use", "port_in_use"],
  ["unsupported", "unsupported"],
]);
const connectionErrorCodes = new Map([
  ["person-declined", "declined_by_person"],
  // The person stopped the agent: every call is refused until they press Resume.
  ["agent-stopped", "stopped_by_person"],
  // The person stopped the device a call worked on: that work ends, and the agent may go on.
  ["work-stopped", "stopped_by_person"],
  ["authority-changed", "access_changed"],
  // The work a call ran in closed under it (went quiet, narrowed): sending it again opens new work.
  ["agent-work-closed", "access_changed"],
  ["target-unavailable", "not_found"],
]);
const toolNames = new Set<string>([
  ...agentTools.map(({ name }) => name),
  "discover",
  "tool_search",
  "tool_call",
]);
type FailureContext = {
  readonly tools: ReadonlySet<string>;
  readonly underGrant?: boolean;
};

/** Whether text names a tool of the catalog that this caller is not offered. */
export function namesUnofferedTool(text: string, offered: ReadonlySet<string>): boolean {
  return (
    text
      .match(/\b[a-z][a-z0-9_]*\b/gu)
      ?.some((name) => toolNames.has(name) && !offered.has(name)) ?? false
  );
}

/**
 * The one rule for text a caller reads that Opensteer wrote: a
 * sentence naming a tool this caller is not offered is left out. Empty when none is left.
 */
export function withoutUnofferedTools(text: string, offered: ReadonlySet<string>): string {
  if (!namesUnofferedTool(text, offered)) return text;
  return (text.match(/[\s\S]+?(?:[.!?]+(?=\s|$)|$)\s*/gu) ?? [])
    .filter((sentence) => !namesUnofferedTool(sentence, offered))
    .join("")
    .trim();
}

/** Opensteer owns the envelopes, not a plugin value, command result, or a person's words. */
const guidanceContainers = new Set([
  "items",
  "item",
  "calls",
  "results",
  "requests",
  "request",
  "outcome",
  "progress",
  "wait",
  "structuredContent",
  "computers",
  "computer",
  "phones",
  "apps",
  "plugins",
  "local",
  "unavailableApps",
  "namespaces",
  "view",
  "guidance",
  "blocked",
  "error",
]);

/** A JSON Schema with each `description` filtered; one left empty is dropped. */
function withoutUnofferedSchemaText(schema: unknown, filter: (text: string) => string): unknown {
  if (Array.isArray(schema)) return schema.map((item) => withoutUnofferedSchemaText(item, filter));
  if (!schema || typeof schema !== "object") return schema;
  const result: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(schema)) {
    if (name !== "description" || typeof item !== "string")
      result[name] = withoutUnofferedSchemaText(item, filter);
    else if (filter(item)) result[name] = filter(item);
  }
  return result;
}

export function withoutUnofferedGuidance<Value>(
  value: Value,
  offered: ReadonlySet<string>,
  tool?: string,
): Value {
  const filter = (text: string) => withoutUnofferedTools(text, offered);
  const visit = (entry: unknown, key?: string): unknown => {
    if (Array.isArray(entry)) return entry.map((item) => visit(item, key));
    if (!entry || typeof entry !== "object") return entry;
    const record = entry as Record<string, unknown>;
    const refusal =
      (key === "blocked" || key === "error") &&
      typeof record.code === "string" &&
      typeof record.message === "string";
    const result: Record<string, unknown> = { ...record };
    for (const [name, item] of Object.entries(record)) {
      if (key === "guidance" && typeof item === "string") {
        const text = filter(item);
        if (text) result[name] = text;
        else delete result[name];
      } else if (guidanceContainers.has(name)) result[name] = visit(item, name);
      // Only direct plugin calls have a Host-owned call envelope inside result.
      else if (
        !key &&
        name === "result" &&
        (!tool || tool === "plugin_call" || tool === "plugin_resume") &&
        item &&
        typeof item === "object" &&
        "execution" in item
      ) {
        result.result = { ...item, execution: visit(item.execution, "execution") };
      } else if (!key && name === "input" && tool === "opensteer_commands") {
        // A command's input schema is Opensteer's own text: its field hints follow the offer too.
        result.input = withoutUnofferedSchemaText(item, filter);
      } else if (key === "execution" && name === "value") {
        const call = (item: unknown) =>
          item &&
          typeof item === "object" &&
          "path" in item &&
          "ok" in item &&
          item.ok === false &&
          "error" in item
            ? { ...item, error: visit(item.error, "error") }
            : item;
        result.value = Array.isArray(item) ? item.map(call) : call(item);
      }
    }
    if (
      (refusal || !key || key === "outcome" || key === "progress") &&
      typeof record.message === "string"
    ) {
      const message = filter(record.message);
      if (message) result.message = message;
      else if (key === "outcome") result.message = "The command failed.";
      else if (key === "progress") result.message = "The command outcome is unconfirmed.";
      else if (refusal) result.message = "Tool call failed.";
      else delete result.message;
    }
    if (typeof record.next === "string") {
      const next = filter(record.next);
      if (next) result.next = next;
      // BlockedSchema requires nonempty text. Other refusals permit a null next.
      else if (key === "blocked") result.next = result.message;
      else if (refusal) result.next = null;
      else delete result.next;
    }
    return result;
  };
  return visit(value) as Value;
}

export function normalizeToolError(failure: AgentToolFailure, context?: FailureContext): ToolError {
  const underGrant = context && context.underGrant !== false;
  const code =
    (underGrant ? connectionErrorCodes.get(failure.reason ?? "") : undefined) ??
    classifiedErrorCodes.get(failure.reason ?? "") ??
    legacyErrorCodes.get(failure.code) ??
    failure.code;
  if (code === "not_found" && underGrant) return { code, message: hiddenTargetMessage, next: null };
  const filter = (text: string) => (context ? withoutUnofferedTools(text, context.tools) : text);
  let next = failure.next ?? null;
  if (
    code !== "not_found" &&
    failure.computerId &&
    failure.capability &&
    !next?.includes(failure.computerId)
  ) {
    const target = `computerId=${failure.computerId}, access=${failure.capability}.`;
    // Files and commands are one choice; the browser and tasks there follow the device's own.
    const askable =
      failure.capability === "apps"
        ? "apps"
        : failure.capability === "files" || failure.capability === "commands"
          ? "files"
          : null;
    next = `${target} ${
      next ??
      (underGrant
        ? ""
        : failure.reason === "device-stopped"
          ? "Check computer_list; wait until the person resumes agents there and do not request access."
          : failure.reason === "device-asleep"
            ? "Check computer_list; wait until it wakes and do not request access."
            : failure.reason === "device-offline"
              ? "Check computer_list; do not request access while it is offline."
              : askable
                ? `Call ${accessRequestCall({ kind: "computer", computerId: failure.computerId, access: askable })} if this task needs it.`
                : "The person can change it in Opensteer.")
    }`.trim();
  }
  return {
    code: code.slice(0, 100) || "internal_error",
    message: filter(failure.message).slice(0, 2000) || "Tool call failed.",
    next: next ? filter(next).slice(0, 2000) || null : null,
    ...(failure.access ? { access: failure.access } : {}),
    ...(failure.device && (code === "computer_asleep" || code === "computer_stopped")
      ? { device: { id: failure.device.id, name: failure.device.name.slice(0, 200) } }
      : {}),
  };
}
/** Both MCP result channels carry exactly the same failure. */
export function agentToolFailureResult(
  failure: AgentToolFailure,
  context?: FailureContext,
  receipt?: ToolFailureReceipt,
) {
  const error = normalizeToolError(failure, context);
  const result = {
    error,
    ...(error.code === "not_found" && context?.underGrant !== false ? {} : receipt),
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
    isError: true,
  };
}

export function agentToolRecordResult(result: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
    ...(result.isError === true ? { isError: true } : {}),
  };
}
