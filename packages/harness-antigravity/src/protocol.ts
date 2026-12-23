import { toolImageMaxBytes, type ProviderProtocolLogger } from "@opensteer/harness";
import {
  normalizeAcpUpdate,
  parseAcpToolCall,
  type AcpNormalizedUpdate,
  type AcpToolCall,
} from "@opensteer/harness-acp";
import { isRecord } from "@opensteer/shared/isRecord";
import { resolve } from "node:path";
import {
  antigravitySubagentBatchTitle,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  parseJsonRecord,
} from "./child-work.js";

const maxToolTextChars = 8_000;
const earlierOutputTruncatedPrefix = "[Earlier output truncated]\n\n";
const commandTruncatedSuffix = "\n\n[Command truncated]";
const maxPayloadDepth = 12;
const maxPayloadNodes = 512;
const maxPayloadTextChars = 64_000;
const maxContentTextChars = 32_000;
const maxPayloadImages = 8;
const maxKeptImageBase64Chars = Math.ceil(toolImageMaxBytes / 3) * 4;

const commandLineFields = new Set(["CommandLine", "command_line", "commandLine", "command"]);
const commandOutputFields = new Set([
  "aggregatedOutput",
  "combinedOutput",
  "combined_output",
  "output",
  "text",
]);
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const clientReadTitles = new Set(["Running client_view_file", "Run client_view_file?"]);
const updateStepsTitles = new Set(["Run update_steps", "Running update_steps"]);

const subagentTitles = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Run start_subagent",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  "Run invoke_subagent",
]);

const manageSubagentsTitles = new Set([
  "Run manage_subagents",
  "Running manage_subagents",
  "Run manage_subagents?",
]);

export type AntigravitySwarmToolName = "post_message" | "read_board" | "swarm" | "swarm_wait";

const swarmToolNames = new Set<string>(["swarm", "post_message", "read_board", "swarm_wait"]);
const swarmTitleToTool = new Map<string, AntigravitySwarmToolName>([
  ["Running swarm", "swarm"],
  ["Run swarm?", "swarm"],
  ["Run swarm", "swarm"],
  ["Running post_message", "post_message"],
  ["Run post_message?", "post_message"],
  ["Run post_message", "post_message"],
  ["Running read_board", "read_board"],
  ["Run read_board?", "read_board"],
  ["Run read_board", "read_board"],
  ["Running swarm_wait", "swarm_wait"],
  ["Run swarm_wait?", "swarm_wait"],
  ["Run swarm_wait", "swarm_wait"],
]);

function copyBoundedText(value: string): string {
  return Buffer.from(value, "utf16le").toString("utf16le");
}

export function boundAntigravityText(value: string, limit: number = maxToolTextChars): string {
  if (value.length <= limit) return value;
  const tail = value.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyBoundedText(`${earlierOutputTruncatedPrefix}${tail}`);
}

export function boundAntigravityCommandText(
  value: string,
  limit: number = maxToolTextChars,
): string {
  if (
    value.length <= limit ||
    (value.length <= limit + earlierOutputTruncatedPrefix.length &&
      value.startsWith(earlierOutputTruncatedPrefix))
  ) {
    return value;
  }
  const tail = value.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyBoundedText(`${earlierOutputTruncatedPrefix}${tail}`);
}

export function boundAntigravityCommandLine(
  value: string,
  limit: number = maxToolTextChars,
): string {
  if (
    value.length <= limit ||
    (value.length <= limit + commandTruncatedSuffix.length &&
      value.endsWith(commandTruncatedSuffix))
  ) {
    return value;
  }
  const head = value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  return copyBoundedText(`${head}${commandTruncatedSuffix}`);
}

function isKeptImageData(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxKeptImageBase64Chars &&
    value.length % 4 === 0 &&
    base64Pattern.test(value)
  );
}

interface PayloadBudget {
  images: number;
  nodes: number;
  text: number;
}

function sanitizeToolValue(
  value: unknown,
  budget: PayloadBudget,
  depth: number,
  fieldName?: string,
): unknown {
  if (depth > maxPayloadDepth || budget.nodes-- <= 0) return undefined;
  if (typeof value === "string") {
    if (/^data:image\//iu.test(value) || budget.text <= 0) return undefined;
    const limit = Math.min(maxToolTextChars, budget.text);
    const bounded =
      fieldName === undefined
        ? boundAntigravityText(value, limit)
        : commandLineFields.has(fieldName)
          ? boundAntigravityCommandLine(value, limit)
          : commandOutputFields.has(fieldName)
            ? boundAntigravityCommandText(value, limit)
            : boundAntigravityText(value, limit);
    budget.text -= bounded.length;
    return bounded;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      if (budget.nodes <= 0) break;
      const sanitized = sanitizeToolValue(item, budget, depth + 1);
      if (sanitized !== undefined) items.push(sanitized);
    }
    return items;
  }
  if (!isRecord(value)) return value;

  const entries: [string, unknown][] = [];
  for (const [key, entryValue] of Object.entries(value)) {
    if (budget.nodes <= 0) break;
    if (
      value.type === "image" &&
      key === "data" &&
      budget.images > 0 &&
      isKeptImageData(entryValue)
    ) {
      budget.images -= 1;
      entries.push([key, entryValue]);
      continue;
    }
    if (
      (value.type === "image" && (key === "data" || key === "blob")) ||
      (key === "blob" &&
        typeof value.mimeType === "string" &&
        value.mimeType.startsWith("image/")) ||
      ((key === "formatted_output" || key === "formattedOutput") &&
        (entryValue === value.combinedOutput || entryValue === value.combined_output))
    ) {
      continue;
    }
    const sanitized = sanitizeToolValue(entryValue, budget, depth + 1, key);
    if (sanitized !== undefined) entries.push([key, sanitized]);
  }
  return Object.fromEntries(entries);
}

/** Bounds depth, node count, text volume, and inline binary bloat on Antigravity tool payloads. */
export function sanitizeAntigravityToolPayload(
  value: unknown,
  options?: { readonly maxText?: number },
): unknown {
  return sanitizeToolValue(
    value,
    {
      images: maxPayloadImages,
      nodes: maxPayloadNodes,
      text: options?.maxText ?? maxPayloadTextChars,
    },
    0,
  );
}

function omitToolSummary(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (!("toolSummary" in record)) return { ...record };
  const { toolSummary: _omitted, ...rest } = record;
  return rest;
}

export function stripAntigravityToolSummary(rawInput: unknown): unknown {
  if (!isRecord(rawInput)) return rawInput;
  let cleaned = omitToolSummary(rawInput);
  if (
    typeof cleaned.name === "string" &&
    isRecord(cleaned.arguments) &&
    "toolSummary" in cleaned.arguments
  ) {
    cleaned = { ...cleaned, arguments: omitToolSummary(cleaned.arguments) };
  }
  if (isRecord(cleaned.Arguments)) {
    let nested = omitToolSummary(cleaned.Arguments);
    if (
      typeof nested.name === "string" &&
      isRecord(nested.arguments) &&
      "toolSummary" in nested.arguments
    ) {
      nested = { ...nested, arguments: omitToolSummary(nested.arguments) };
    }
    cleaned = { ...cleaned, Arguments: nested };
  }
  return cleaned;
}

/**
 * Extracts the child session UUID when Antigravity forwards a child subagent's
 * tool call on the parent stream using `<child-uuid>:<call-id>`.
 */
export function antigravityChildToolSessionId(
  toolCallId: string,
  sessionId: string | undefined,
): string | undefined {
  const colon = toolCallId.indexOf(":");
  if (colon <= 0 || toolCallId.slice(colon + 1).trim().length === 0) return undefined;
  const prefix = toolCallId.slice(0, colon);
  if (!uuidPattern.test(prefix)) return undefined;
  if (sessionId && prefix.toLowerCase() === sessionId.trim().toLowerCase()) return undefined;
  return prefix;
}

/** Returns true when a session update is a forwarded child tool call (`<child-uuid>:<call-id>`). */
export function isAntigravityForwardedChildToolUpdate(
  sessionId: string | undefined,
  update: unknown,
): boolean {
  if (!isRecord(update) || typeof update.sessionUpdate !== "string") return false;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update" &&
    update.sessionUpdate !== "tool_call_content_chunk"
  ) {
    return false;
  }
  if (typeof update.toolCallId !== "string") return false;
  return antigravityChildToolSessionId(update.toolCallId, sessionId) !== undefined;
}

export interface AntigravityPlanEntry {
  readonly content: string;
  readonly priority: "medium";
  readonly status: string;
}

/** Parses Antigravity's `update_steps` raw input into normalized ACP plan entries. */
export function antigravityUpdateSteps(
  rawInput: unknown,
): readonly AntigravityPlanEntry[] | undefined {
  if (!isRecord(rawInput) || !Array.isArray(rawInput.steps)) return undefined;
  return rawInput.steps.flatMap((step): AntigravityPlanEntry[] => {
    if (!isRecord(step) || typeof step.title !== "string") return [];
    const status =
      step.status === "done"
        ? "completed"
        : typeof step.status === "string"
          ? step.status
          : "pending";
    return [{ content: step.title, priority: "medium", status }];
  });
}

function antigravityClientReadPath(update: Readonly<Record<string, unknown>>): string | undefined {
  const title = typeof update.title === "string" ? update.title : undefined;
  if (!title || !clientReadTitles.has(title)) return undefined;
  const locations = Array.isArray(update.locations) ? update.locations : undefined;
  const firstPath =
    locations && isRecord(locations[0]) && typeof locations[0].path === "string"
      ? locations[0].path
      : undefined;
  const rawInputPath =
    isRecord(update.rawInput) && typeof update.rawInput.absolute_path === "string"
      ? update.rawInput.absolute_path
      : undefined;
  const candidate = firstPath ?? rawInputPath;
  return candidate && candidate.length > 0 ? candidate : undefined;
}

export interface AntigravityReadRepair {
  /** Resets tracked `client_view_file` state at the start of a new prompt. */
  reset(): void;
  /**
   * Records the outcome of an `fs/read_text_file` RPC served by the client.
   * When a matching in-progress `client_view_file` call was already announced and
   * the read succeeded, returns its `{ sessionId, toolCallId }` so the caller can
   * emit a synthetic `completed` update.
   */
  attempted(
    path: string,
    served: boolean,
  ): { readonly sessionId: string; readonly toolCallId: string } | undefined;
  /**
   * Repairs `client_view_file` tool updates whose underlying `fs/read_text_file`
   * call was already served by the client (upgrading stuck `in_progress` or bogus
   * `failed` frames to `completed` and stripping bogus failure `rawOutput`).
   */
  repair(sessionId: string, update: unknown): unknown;
}

/**
 * Antigravity's `client_view_file` sometimes reports `failed` (or stays open)
 * even after our client cleanly served `fs/read_text_file`. This state machine
 * correlates the two sides by path and repairs already-served reads.
 */
export function createAntigravityReadRepair(cwd?: string): AntigravityReadRepair {
  const tracked = new Map<
    string,
    { outcome?: "refused" | "served"; readonly path: string; readonly sessionId: string }
  >();
  const unmatched: { readonly outcome: "refused" | "served"; readonly path: string }[] = [];

  const pathsMatch = (left: string, right: string): boolean => {
    if (left === right) return true;
    if (!cwd) return false;
    return resolve(cwd, left) === resolve(cwd, right);
  };

  return {
    reset() {
      tracked.clear();
      unmatched.length = 0;
    },
    attempted(path, served) {
      const outcome = served ? "served" : "refused";
      for (const [toolCallId, entry] of tracked) {
        if (entry.outcome === undefined && pathsMatch(entry.path, path)) {
          entry.outcome = outcome;
          return served ? { sessionId: entry.sessionId, toolCallId } : undefined;
        }
      }
      unmatched.push({ outcome, path });
      return undefined;
    },
    repair(sessionId, update) {
      if (!isRecord(update)) return update;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        return update;
      }
      if (typeof update.toolCallId !== "string" || !update.toolCallId) return update;
      const toolCallId = update.toolCallId;
      const readPath = antigravityClientReadPath(update);
      if (readPath !== undefined && !tracked.has(toolCallId)) {
        const matchIndex = unmatched.findIndex((entry) => pathsMatch(entry.path, readPath));
        const prior = matchIndex === -1 ? undefined : unmatched.splice(matchIndex, 1)[0]?.outcome;
        tracked.set(toolCallId, {
          ...(prior !== undefined ? { outcome: prior } : {}),
          path: readPath,
          sessionId,
        });
      }
      const entry = tracked.get(toolCallId);
      const status = typeof update.status === "string" ? update.status : undefined;
      if (status === "pending" || status === "in_progress") {
        if (entry?.outcome === "served") {
          return { ...update, status: "completed" };
        }
        return update;
      }
      if (status === "completed" || status === "failed") {
        tracked.delete(toolCallId);
        if (status === "failed" && entry?.outcome === "served") {
          const { rawOutput: _discarded, ...rest } = update;
          return { ...rest, status: "completed" };
        }
      }
      return update;
    },
  };
}

export interface AntigravitySwarmToolInfo {
  readonly action?: string;
  readonly mcp: boolean;
  readonly tool: AntigravitySwarmToolName;
}

function isSwarmToolName(value: unknown): value is AntigravitySwarmToolName {
  return typeof value === "string" && swarmToolNames.has(value);
}

export function identifyAntigravitySwarmToolCall(
  call: Pick<AcpToolCall, "kind" | "meta" | "rawInput" | "title">,
): AntigravitySwarmToolInfo | undefined {
  const meta = call.meta;
  const mcp = isRecord(meta) && meta.is_mcp_tool_call === true;
  const agyMeta = isRecord(meta) && isRecord(meta.antigravity) ? meta.antigravity : undefined;
  const swarmMeta = isRecord(agyMeta?.swarm) ? agyMeta.swarm : undefined;
  const tool = isSwarmToolName(swarmMeta?.tool)
    ? swarmMeta.tool
    : call.title !== undefined
      ? swarmTitleToTool.get(call.title.trim())
      : undefined;
  if (tool === undefined) return undefined;
  if (
    ((tool === "swarm" || tool === "post_message") &&
      call.kind !== undefined &&
      call.kind !== "other") ||
    (tool === "read_board" &&
      call.kind !== undefined &&
      call.kind !== "other" &&
      call.kind !== "read") ||
    (tool === "swarm_wait" &&
      call.kind !== undefined &&
      call.kind !== "other" &&
      call.kind !== "think")
  ) {
    return undefined;
  }
  const metaAction =
    typeof swarmMeta?.action === "string" && swarmMeta.action.trim()
      ? swarmMeta.action.trim()
      : undefined;
  const inputAction =
    isRecord(call.rawInput) &&
    typeof call.rawInput.action === "string" &&
    call.rawInput.action.trim()
      ? call.rawInput.action.trim()
      : undefined;
  const action = metaAction ?? inputAction;
  return {
    ...(action !== undefined ? { action } : {}),
    mcp,
    tool,
  };
}

export function formatAntigravitySwarmToolPresentation(
  tool: AntigravitySwarmToolName,
  action: string | undefined,
  rawInput: unknown,
): { readonly kind: string; readonly title: string } {
  const input = isRecord(rawInput) ? rawInput : undefined;
  const cleanHandle = (value: unknown) =>
    typeof value === "string" ? value.trim().replace(/^@/u, "") : "";
  const cleanChannel = (value: unknown) =>
    typeof value === "string" ? value.trim().replace(/^#/u, "") : "";

  switch (tool) {
    case "swarm": {
      const name = cleanHandle(input?.name);
      switch (action?.toLowerCase()) {
        case "add": {
          const tasksCount = Array.isArray(input?.tasks) ? input.tasks.length : 0;
          const nCount =
            typeof input?.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
          const count = Math.max(tasksCount, nCount);
          if (count > 1 && name.length > 0) {
            return { kind: "other", title: `Add ${count} swarm workers (@${name}-1..${count})` };
          }
          if (count > 1) return { kind: "other", title: `Add ${count} swarm workers` };
          return {
            kind: "other",
            title: name.length > 0 ? `Add swarm worker @${name}` : "Add swarm worker",
          };
        }
        case "kill":
          return {
            kind: "other",
            title: name.length > 0 ? `Stop swarm worker @${name}` : "Stop swarm worker",
          };
        case "status":
          return { kind: "other", title: "Check swarm status" };
        case "models":
          return { kind: "other", title: "List swarm models" };
        case "model": {
          const model = typeof input?.model === "string" ? input.model.trim() : "";
          if (name.length > 0 && model.length > 0) {
            return { kind: "other", title: `Switch @${name} model to ${model}` };
          }
          if (name.length > 0) return { kind: "other", title: `Switch swarm model for @${name}` };
          if (model.length > 0) return { kind: "other", title: `Switch swarm model to ${model}` };
          return { kind: "other", title: "Switch swarm model" };
        }
        case "title": {
          const title = typeof input?.title === "string" ? input.title.trim() : "";
          return {
            kind: "other",
            title: title.length > 0 ? `Set swarm title "${title}"` : "Set swarm title",
          };
        }
        case "channel": {
          const op = typeof input?.op === "string" ? input.op.trim() : "";
          const channel = cleanChannel(input?.channel);
          if (op.length > 0 && channel.length > 0) {
            return { kind: "other", title: `Swarm channel ${op} #${channel}` };
          }
          if (op.length > 0) return { kind: "other", title: `Swarm channel ${op}` };
          return { kind: "other", title: "Manage swarm channels" };
        }
        case "join": {
          const swarm = typeof input?.swarm === "string" ? input.swarm.trim() : "";
          return { kind: "other", title: swarm.length > 0 ? `Join swarm ${swarm}` : "Join swarm" };
        }
        default:
          return { kind: "other", title: "Run swarm" };
      }
    }
    case "post_message": {
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" ? `Post to #${channel}` : "Post to swarm board",
      };
    }
    case "read_board": {
      if (input?.status === true) return { kind: "other", title: "Read swarm status" };
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" && channel !== "*"
            ? `Read #${channel}`
            : "Read swarm board",
      };
    }
    case "swarm_wait":
      return { kind: "think", title: "Wait for swarm board" };
  }
}

export function classifyAntigravitySubagentToolCall(
  call: Pick<AcpToolCall, "kind" | "meta" | "rawInput" | "title">,
): "mcp" | "subagent" | undefined {
  if (call.kind !== undefined && call.kind !== "other") return undefined;
  const swarm = identifyAntigravitySwarmToolCall(call);
  if (swarm !== undefined) {
    if (swarm.tool !== "swarm") return undefined;
    if (swarm.mcp) return "mcp";
    return swarm.action?.toLowerCase() === "add" ? "subagent" : undefined;
  }
  if (call.title === undefined || !subagentTitles.has(call.title.trim())) return undefined;
  return isRecord(call.meta) && call.meta.is_mcp_tool_call === true ? "mcp" : "subagent";
}

export function extractAntigravityChildSessionId(
  call: Pick<AcpToolCall, "rawOutput">,
): string | undefined {
  const output = parseJsonRecord(call.rawOutput);
  if (output) {
    for (const key of ["conversation_id", "conversationId"] as const) {
      const candidate = output[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  if (typeof call.rawOutput === "string") {
    const match = /\bconversation(?:_id|Id)["']?\s*[:=]\s*["']?([0-9a-f-]{8,64})/iu.exec(
      call.rawOutput,
    );
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export function extractAntigravitySubagentModel(
  call: Pick<AcpToolCall, "rawInput" | "rawOutput">,
): string | undefined {
  const output = parseJsonRecord(call.rawOutput);
  if (typeof output?.model === "string" && output.model.trim()) return output.model.trim();
  if (isRecord(call.rawInput)) {
    for (const key of ["model", "Model"] as const) {
      const value = call.rawInput[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return undefined;
}

export function antigravitySubagentOutput(
  call: Pick<AcpToolCall, "rawOutput">,
): string | undefined {
  if (typeof call.rawOutput === "string" && call.rawOutput.trim()) {
    return boundAntigravityText(call.rawOutput.trim());
  }
  return undefined;
}

/** Extracts a command exit code from `rawOutput` or `_meta.command_result`. */
export function extractAntigravityExitCode(
  call: Pick<AcpToolCall, "meta" | "rawOutput">,
): number | undefined {
  for (const container of [
    call.rawOutput,
    isRecord(call.meta) ? call.meta.command_result : undefined,
  ]) {
    if (!isRecord(container)) continue;
    const raw = container.exitCode ?? container.exit_code;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  }
  return undefined;
}

function hasCommandInput(rawInput: unknown): boolean {
  if (!isRecord(rawInput)) return false;
  for (const key of commandLineFields) {
    const value = rawInput[key];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

/** Returns true when a settled Antigravity tool call represents a cancelled execution. */
export function isAntigravityCancelledToolCall(call: AcpToolCall): boolean {
  if (call.status === "cancelled") return true;
  if (!isRecord(call.rawOutput)) return false;
  if (call.rawOutput.cancelled === true || call.rawOutput.canceled === true) return true;
  const outputStatus =
    typeof call.rawOutput.status === "string" ? call.rawOutput.status.trim().toUpperCase() : "";
  return outputStatus === "CANCELLED" || outputStatus === "CANCELED";
}

function normalizeSwarmPresentation(call: AcpToolCall): AcpToolCall {
  const swarm = identifyAntigravitySwarmToolCall(call);
  if (!swarm || swarm.mcp) return call;
  const isRawSwarmTitle = call.title !== undefined && swarmTitleToTool.has(call.title.trim());
  const presentation = isRawSwarmTitle
    ? formatAntigravitySwarmToolPresentation(swarm.tool, swarm.action, call.rawInput)
    : undefined;
  const existingMeta = isRecord(call.meta) ? call.meta : {};
  const existingAntigravity = isRecord(existingMeta.antigravity) ? existingMeta.antigravity : {};
  return {
    ...call,
    ...(presentation
      ? { kind: presentation.kind, title: boundAntigravityText(presentation.title) }
      : {}),
    meta: {
      ...existingMeta,
      antigravity: {
        ...existingAntigravity,
        swarm: {
          tool: swarm.tool,
          ...(swarm.action !== undefined ? { action: swarm.action } : {}),
        },
      },
    },
  };
}

/**
 * Normalizes a single Antigravity tool call frame:
 * - Promotes non-zero command `exitCode` on `completed` execute calls to `status: "failed"`
 * - Sanitizes and bounds oversized `rawInput`, `rawOutput`, `content`, `meta`, and `title`
 * - Strips Antigravity `toolSummary` noise
 * - Enriches native swarm tool presentation and metadata
 */
export function normalizeAntigravityToolCallFrame(
  call: AcpToolCall,
  options?: { readonly knownExecute?: boolean },
): AcpToolCall {
  const isExecute =
    options?.knownExecute === true || call.kind === "execute" || hasCommandInput(call.rawInput);
  const exitCode = extractAntigravityExitCode(call);
  const promotedStatus =
    (isExecute || (exitCode !== undefined && call.kind === undefined)) &&
    call.status === "completed" &&
    exitCode !== undefined &&
    exitCode !== 0
      ? "failed"
      : call.status;

  const sanitizedInput =
    call.rawInput !== undefined
      ? sanitizeAntigravityToolPayload(stripAntigravityToolSummary(call.rawInput))
      : undefined;
  const sanitizedOutput =
    call.rawOutput !== undefined ? sanitizeAntigravityToolPayload(call.rawOutput) : undefined;
  const sanitizedContent =
    call.content !== undefined
      ? (() => {
          const result = sanitizeAntigravityToolPayload(call.content, {
            maxText: maxContentTextChars,
          });
          return Array.isArray(result) ? result : [];
        })()
      : undefined;
  const sanitizedMeta =
    call.meta !== undefined
      ? (() => {
          const result = sanitizeAntigravityToolPayload(call.meta);
          return isRecord(result) ? result : undefined;
        })()
      : undefined;

  const normalized: AcpToolCall = {
    ...call,
    ...(isExecute ? { kind: "execute" } : {}),
    ...(promotedStatus !== undefined ? { status: promotedStatus } : {}),
    ...(call.title !== undefined ? { title: boundAntigravityText(call.title) } : {}),
    ...(sanitizedInput !== undefined ? { rawInput: sanitizedInput } : {}),
    ...(sanitizedOutput !== undefined ? { rawOutput: sanitizedOutput } : {}),
    ...(sanitizedContent !== undefined ? { content: sanitizedContent } : {}),
    ...(sanitizedMeta !== undefined ? { meta: sanitizedMeta } : {}),
  };
  return normalizeSwarmPresentation(normalized);
}

export interface AntigravityProtocolSession {
  normalizeUpdate(update: unknown, sessionId?: string): readonly AcpNormalizedUpdate[];
  toolUpdates(call: AcpToolCall): readonly AcpNormalizedUpdate[];
}

/**
 * Per-session Antigravity protocol normalizer and child-work bridge:
 * 1. Filters forwarded child tool calls (`<child-uuid>:<call-id>`) out of root updates.
 * 2. Translates `update_steps` calls into native ACP `plan` updates.
 * 3. Promotes non-zero command `exitCode` to `failed` across `tool_call` -> `tool_call_update`.
 * 4. Bounds and sanitizes oversized tool payloads.
 * 5. Bridges native `invoke_subagent`, `start_subagent`, and `swarm` calls into
 *    Opensteer's `subagent` node lifecycle (including kill settlement).
 */
export function createAntigravityProtocolSession(options?: {
  readonly protocolLogger?: ProviderProtocolLogger;
}): AntigravityProtocolSession {
  const updateStepsCalls = new Set<string>();
  const executeToolCalls = new Set<string>();
  const subagentByChildSession = new Map<string, string>();
  const swarmCallByWorkerName = new Map<string, string>();
  const activeNonSwarmSubagentKeys = new Set<string>();

  return {
    normalizeUpdate(update, sessionId) {
      if (isAntigravityForwardedChildToolUpdate(sessionId, update)) {
        options?.protocolLogger?.logMeta("antigravity.child_tool.filtered", {
          sessionId: sessionId ?? null,
          toolCallId:
            isRecord(update) && typeof update.toolCallId === "string" ? update.toolCallId : null,
        });
        return [{ kind: "ignore" }];
      }

      if (
        isRecord(update) &&
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
      ) {
        const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
        if (toolCallId) {
          const stepKey = `${sessionId ?? ""}\0${toolCallId}`;
          const title = typeof update.title === "string" ? update.title.trim() : undefined;
          const kind = typeof update.kind === "string" ? update.kind : undefined;
          if (
            title !== undefined &&
            updateStepsTitles.has(title) &&
            (kind === undefined || kind === "other")
          ) {
            updateStepsCalls.add(stepKey);
          }
          if (updateStepsCalls.has(stepKey)) {
            if (
              update.status === "completed" ||
              update.status === "failed" ||
              update.status === "cancelled"
            ) {
              updateStepsCalls.delete(stepKey);
            }
            const steps = antigravityUpdateSteps(update.rawInput);
            return steps !== undefined
              ? [
                  {
                    kind: "plan",
                    steps: steps.map(({ content, status }) => ({ step: content, status })),
                  },
                ]
              : [{ kind: "ignore" }];
          }
        }

        const parsed = parseAcpToolCall(update);
        if (!parsed) return [{ kind: "ignore" }];
        const isExecute = parsed.kind === "execute" || hasCommandInput(parsed.rawInput);
        if (isExecute) executeToolCalls.add(parsed.id);
        const normalized = normalizeAntigravityToolCallFrame(parsed, {
          knownExecute: executeToolCalls.has(parsed.id),
        });
        if (
          normalized.status === "completed" ||
          normalized.status === "failed" ||
          normalized.status === "cancelled"
        ) {
          executeToolCalls.delete(parsed.id);
        }
        return [{ kind: "tool", toolCall: normalized }];
      }

      const normalized = normalizeAcpUpdate(update);
      if (isRecord(update) && update.sessionUpdate === "usage_update") {
        return [...normalized, { kind: "reply-ended" }];
      }
      return normalized.length > 0 ? normalized : [{ kind: "ignore" }];
    },

    toolUpdates(call) {
      const subagentKind = classifyAntigravitySubagentToolCall(call);
      if (subagentKind === "subagent") {
        const launches = antigravitySubagentLaunches(call.rawInput);
        const description = launches ? describeAntigravitySubagentLaunches(launches) : undefined;
        const childSessionId = extractAntigravityChildSessionId(call);
        const model = extractAntigravitySubagentModel(call);
        const output = antigravitySubagentOutput(call);
        const swarm = identifyAntigravitySwarmToolCall(call);

        if (childSessionId) {
          subagentByChildSession.set(childSessionId, call.id);
        }
        if (swarm?.tool === "swarm") {
          const workerName =
            isRecord(call.rawInput) && typeof call.rawInput.name === "string"
              ? call.rawInput.name.trim().replace(/^@/u, "").toLowerCase()
              : "";
          if (workerName) swarmCallByWorkerName.set(workerName, call.id);
        } else {
          activeNonSwarmSubagentKeys.add(call.id);
        }

        const state =
          call.status === "failed"
            ? "failed"
            : call.status === "cancelled"
              ? "interrupted"
              : "started";
        if (state === "failed" || state === "interrupted") {
          activeNonSwarmSubagentKeys.delete(call.id);
        }
        return [
          {
            key: call.id,
            kind: "subagent",
            // ACP reports the launch and explicit kills. Only agy’s private session files track natural exits.
            awaited: false,
            originCallId: call.id,
            prompt: description?.prompt ?? output ?? call.title ?? antigravitySubagentBatchTitle,
            state,
            title: description?.title ?? antigravitySubagentBatchTitle,
            ...(model ? { model } : {}),
            ...(childSessionId ? { sessionReference: childSessionId } : {}),
            ...(state === "failed" && output ? { result: output } : {}),
          },
        ];
      }

      // Settle tracked swarm worker nodes on `swarm(action: "kill")`.
      const swarm = identifyAntigravitySwarmToolCall(call);
      if (
        swarm &&
        !swarm.mcp &&
        swarm.tool === "swarm" &&
        swarm.action?.toLowerCase() === "kill" &&
        call.status === "completed"
      ) {
        const workerName =
          isRecord(call.rawInput) && typeof call.rawInput.name === "string"
            ? call.rawInput.name.trim().replace(/^@/u, "").toLowerCase()
            : "";
        const targetKey = workerName ? swarmCallByWorkerName.get(workerName) : undefined;
        if (targetKey) {
          swarmCallByWorkerName.delete(workerName);
          return [{ key: targetKey, kind: "subagent", state: "interrupted" }];
        }
      }

      // Settle tracked subagent nodes on `manage_subagents(action: "kill" | "kill_all")`.
      if (
        call.title !== undefined &&
        manageSubagentsTitles.has(call.title.trim()) &&
        !(isRecord(call.meta) && call.meta.is_mcp_tool_call === true) &&
        call.status === "completed" &&
        isRecord(call.rawInput)
      ) {
        const action =
          typeof call.rawInput.Action === "string"
            ? call.rawInput.Action.trim().toLowerCase()
            : typeof call.rawInput.action === "string"
              ? call.rawInput.action.trim().toLowerCase()
              : "";
        if (action === "kill_all") {
          const keys = [...activeNonSwarmSubagentKeys];
          activeNonSwarmSubagentKeys.clear();
          return keys.map((key) => ({
            key,
            kind: "subagent" as const,
            state: "interrupted" as const,
          }));
        }
        if (action === "kill") {
          const rawIds = call.rawInput.ConversationIds ?? call.rawInput.conversationIds;
          if (Array.isArray(rawIds)) {
            const updates: AcpNormalizedUpdate[] = [];
            for (const id of rawIds) {
              if (typeof id !== "string") continue;
              const key = subagentByChildSession.get(id.trim());
              if (!key) continue;
              subagentByChildSession.delete(id.trim());
              activeNonSwarmSubagentKeys.delete(key);
              updates.push({ key, kind: "subagent", state: "interrupted" });
            }
            return updates;
          }
        }
      }

      return [];
    },
  };
}
