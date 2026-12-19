import { constants as fsConstants } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { isRecord } from "@opensteer/shared/isRecord";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import { z } from "zod";
import { antigravityManagedPath, antigravityProfileRoot, protoFields } from "./profile-paths.js";

export const antigravitySubagentBatchTitle = "Antigravity subagent batch";

const maxTranscriptReadBytes = 256 * 1_024;
const maxManagedFileBytes = 1_024 * 1_024;
const maxDetachedChildren = 1_024;
const maxMessageChars = 32_000;
const maxReasoningChars = 16_000;
const maxErrorChars = 4_000;
const maxToolOutputChars = 8_000;
const safeSessionIdPattern = /^[A-Za-z0-9-]{1,64}$/u;

const SingleSubagentSchema = z.object({
  Prompt: z.string(),
  Role: z.string(),
});

const SubagentInputSchema = z.union([
  z.object({ Subagents: z.array(SingleSubagentSchema).min(1) }),
  SingleSubagentSchema,
]);

const SwarmAddInputSchema = z.object({
  action: z.string(),
  brief: z.string().optional(),
  n: z.number().optional(),
  name: z.string().optional(),
  role: z.string().optional(),
  tasks: z.array(z.string()).optional(),
});

const TranscriptLineSchema = z.object({
  content: z.string().optional(),
  created_at: z.string().optional(),
  error: z.string().optional(),
  model: z.string().optional(),
  source: z.string().optional(),
  status: z.string().optional(),
  step_index: z.number().int().nonnegative(),
  thinking: z.string().optional(),
  tool_calls: z
    .array(
      z.object({
        args: z.unknown().optional(),
        name: z.string(),
      }),
    )
    .optional(),
  type: z.string(),
});

const SwarmMembersFileSchema = z.object({
  members: z
    .record(
      z.string(),
      z.object({
        conversation_id: z.string().optional(),
        desired_state: z.string().optional(),
        killed: z.boolean().optional(),
        phase: z.string().optional(),
        role: z.string().optional(),
        wake_mode: z.string().optional(),
      }),
    )
    .optional(),
});

const DetachedSubagentSchema = z.object({
  conversationId: z.string().optional(),
  state: z.string().optional(),
  subagentDescriptor: z.object({ role: z.string().optional() }).optional(),
});

export interface AntigravitySubagentLaunch {
  readonly prompt: string;
  readonly role: string;
}

export interface AntigravitySubagentDescription {
  readonly prompt: string;
  readonly title: string;
}

export type AntigravitySubagentTranscriptEntry =
  | {
      readonly createdAt?: string;
      readonly itemId: string;
      readonly kind: "user_message";
      readonly text: string;
    }
  | {
      readonly createdAt?: string;
      readonly itemId: string;
      readonly kind: "assistant_message";
      readonly text: string;
    }
  | {
      readonly createdAt?: string;
      readonly itemId: string;
      readonly kind: "reasoning";
      readonly status: "completed" | "running";
      readonly text: string;
      readonly title: string;
    }
  | {
      readonly createdAt?: string;
      readonly itemId: string;
      readonly kind: "error";
      readonly message: string;
    }
  | {
      readonly createdAt?: string;
      readonly itemId: string;
      readonly kind: "tool";
      readonly name: string;
      readonly output?: string;
      readonly status: "completed" | "failed" | "in_progress" | "interrupted";
    };

export interface AntigravitySwarmDiskMember {
  readonly conversationId: string;
  readonly killed: boolean;
  readonly name: string;
  readonly parked: boolean;
  readonly role: string;
  readonly stopped: boolean;
  readonly working: boolean;
}

function swarmAddLaunches(rawInput: unknown): readonly AntigravitySubagentLaunch[] | undefined {
  const parsed = SwarmAddInputSchema.safeParse(rawInput);
  if (!parsed.success || parsed.data.action.trim().toLowerCase() !== "add") return undefined;
  const data = parsed.data;
  const cleanName = data.name?.trim().replace(/^@/u, "") ?? "";
  const brief = data.brief?.trim() ?? "";
  const tasks = data.tasks ?? [];
  const countArg = data.n !== undefined && Number.isFinite(data.n) ? Math.trunc(data.n) : 0;
  const count = Math.min(Math.max(tasks.length, countArg, 1), 64);
  const roleSuffix =
    data.role !== undefined && data.role.trim().length > 0 && data.role.trim() !== "worker"
      ? ` (${data.role.trim()})`
      : "";

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        prompt,
        role: cleanName.length > 0 ? `@${cleanName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
      },
    ];
  }

  return Array.from({ length: count }, (_unused, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    return {
      prompt,
      role:
        cleanName.length > 0
          ? `@${cleanName}-${index + 1}${roleSuffix}`
          : `Swarm worker ${index + 1}${roleSuffix}`,
    };
  });
}

/**
 * Extracts subagent launch descriptors from Antigravity's `invoke_subagent`,
 * `start_subagent`, or `swarm(action: "add")` raw input payloads.
 */
export function antigravitySubagentLaunches(
  rawInput: unknown,
): readonly AntigravitySubagentLaunch[] | undefined {
  const parsed = SubagentInputSchema.safeParse(rawInput);
  if (parsed.success) {
    const items = "Subagents" in parsed.data ? parsed.data.Subagents : [parsed.data];
    return items.map((item) => ({ prompt: item.Prompt, role: item.Role }));
  }
  return swarmAddLaunches(rawInput);
}

export function describeAntigravitySubagentLaunches(
  launches: readonly AntigravitySubagentLaunch[],
): AntigravitySubagentDescription {
  const [first] = launches;
  if (launches.length === 1 && first !== undefined) {
    return { prompt: first.prompt, title: first.role };
  }
  return {
    prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join("\n\n"),
    title: launches.map((launch) => launch.role).join(", "),
  };
}

/**
 * Inspects a protobuf-encoded `PLANNER_RESPONSE` step payload (`step_format = 0`).
 * Field 20 is the planner response message; repeated field 7 inside it holds tool calls.
 * Returns `false` when the planner step is a final answer with zero tool calls,
 * `true` when it requested tools, or `undefined` if the payload cannot be decoded.
 */
export function plannerResponseHasToolCalls(payload: Uint8Array): boolean | undefined {
  try {
    const plannerField = protoFields(payload).find(([field]) => field === 20)?.[1];
    if (plannerField === undefined) return undefined;
    return protoFields(plannerField).some(([field]) => field === 7);
  } catch {
    return undefined;
  }
}

const controlStepTypes = new Set([
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

function capText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

function cleanToolResultContent(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  const lines = content.split(/\r?\n/u);
  let index = 0;
  while (index < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[index] ?? "")) {
    index += 1;
  }
  const rest = lines.slice(index).join("\n").trim();
  return rest.length > 0 ? rest : undefined;
}

function extractDeliveredSystemMessage(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  let body: string | undefined;
  const tag = "<SYSTEM_MESSAGE>";
  for (let pos = content.indexOf(tag); pos !== -1; pos = content.indexOf(tag, pos + 1)) {
    let cursor = pos + tag.length;
    let sawNewline = false;
    while (cursor < content.length && /\s/u.test(content[cursor]!)) {
      if (content[cursor] === "\n") sawNewline = true;
      cursor += 1;
    }
    if (!sawNewline || !content.startsWith("[Message]", cursor)) continue;
    const end = content.indexOf("</SYSTEM_MESSAGE>", cursor);
    body = content.slice(cursor, end === -1 ? undefined : end).trim();
    break;
  }
  if (body === undefined && content.trimStart().startsWith("[Message]")) {
    body = content.trim();
  }
  if (body === undefined) return undefined;
  const contentIndex = body.indexOf(" content=");
  if (contentIndex === -1) return undefined;
  const extracted = body.slice(contentIndex + " content=".length).trim();
  return extracted.length > 0 ? extracted : undefined;
}

function openingEnvelopeEnd(
  steps: readonly z.infer<typeof TranscriptLineSchema>[],
  prompt: string,
): number {
  if (steps[0]?.step_index !== 0) return -1;
  if (prompt === "") return steps[0].type === "SYSTEM_MESSAGE" ? 0 : -1;
  const paragraphs = prompt
    .split("\n\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.type === "CHECKPOINT") continue;
    if (step.type !== "SYSTEM_MESSAGE") return -1;
    const body = step.content ?? "";
    if (paragraphs.every((part) => body.includes(part))) return index;
  }
  return -1;
}

function mapTranscriptToolStatus(
  step: z.infer<typeof TranscriptLineSchema> | undefined,
  finalize: boolean,
): "completed" | "failed" | "in_progress" | "interrupted" {
  if (step === undefined) return finalize ? "interrupted" : "in_progress";
  const normalized = step.status?.trim().toUpperCase();
  if (
    normalized === "ERROR" ||
    normalized === "FAILED" ||
    normalized === "CANCELED" ||
    normalized === "CANCELLED"
  ) {
    return "failed";
  }
  if (normalized === "RUNNING" || normalized === "PENDING" || normalized === "IN_PROGRESS") {
    return finalize ? "interrupted" : "in_progress";
  }
  return "completed";
}

/** Converts an Antigravity child `transcript.jsonl` into structured subagent entries. */
export function transcriptToSubagentEntries(
  contents: string,
  options: {
    readonly childLabel?: string;
    readonly childPrefix?: string;
    readonly finalize?: boolean;
    readonly prompt: string;
    readonly truncated?: boolean;
  },
): readonly AntigravitySubagentTranscriptEntry[] {
  const steps = contents.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const parsed = TranscriptLineSchema.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
  const prefix = options.childPrefix ?? "";
  const label = options.childLabel?.trim() || undefined;
  const finalize = options.finalize === true;
  let skippingTruncatedFragment = options.truncated === true;
  const startAfter = openingEnvelopeEnd(steps, options.prompt.trim());
  const entries: AntigravitySubagentTranscriptEntry[] = [];

  for (let index = startAfter + 1; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.type === "CHECKPOINT") continue;
    if (skippingTruncatedFragment && !controlStepTypes.has(step.type)) continue;
    skippingTruncatedFragment = false;

    const createdAt = step.created_at;
    if (step.type === "SYSTEM_MESSAGE") {
      const message = extractDeliveredSystemMessage(step.content);
      if (message !== undefined) {
        entries.push({
          ...(createdAt ? { createdAt } : {}),
          itemId: `${prefix}step:${step.step_index}:user`,
          kind: "user_message",
          text: capText(message, maxMessageChars),
        });
      }
      continue;
    }
    if (step.type === "USER_INPUT") {
      const message = step.content?.trim();
      if (message) {
        entries.push({
          ...(createdAt ? { createdAt } : {}),
          itemId: `${prefix}step:${step.step_index}:user`,
          kind: "user_message",
          text: capText(message, maxMessageChars),
        });
      }
      continue;
    }
    if (step.type === "ERROR_MESSAGE") {
      const message = (step.error ?? step.content ?? "").trim();
      if (message) {
        entries.push({
          ...(createdAt ? { createdAt } : {}),
          itemId: `${prefix}step:${step.step_index}:error`,
          kind: "error",
          message: capText(message, maxErrorChars),
        });
      }
      continue;
    }
    if (step.type === "PLANNER_RESPONSE") {
      const thinking = step.thinking?.trim();
      if (thinking) {
        const upper = step.status?.trim().toUpperCase();
        const running =
          !finalize && (upper === "RUNNING" || upper === "PENDING" || upper === "IN_PROGRESS");
        entries.push({
          ...(createdAt ? { createdAt } : {}),
          itemId: `${prefix}step:${step.step_index}:thinking`,
          kind: "reasoning",
          status: running ? "running" : "completed",
          text: capText(thinking, maxReasoningChars),
          title: label ? `${label} · Thinking` : "Thinking",
        });
      }
      const text = step.content?.trim();
      if (text) {
        const capped = capText(text, maxMessageChars);
        entries.push({
          ...(createdAt ? { createdAt } : {}),
          itemId: `${prefix}step:${step.step_index}:assistant`,
          kind: "assistant_message",
          text: label ? `**${label}**\n\n${capped}` : capped,
        });
      }
      const toolCalls = step.tool_calls ?? [];
      if (toolCalls.length > 0) {
        const results: z.infer<typeof TranscriptLineSchema>[] = [];
        let cursor = index + 1;
        while (cursor < steps.length && results.length < toolCalls.length) {
          const candidate = steps[cursor]!;
          if (candidate.type === "CHECKPOINT") {
            cursor += 1;
            continue;
          }
          if (controlStepTypes.has(candidate.type)) break;
          results.push(candidate);
          cursor += 1;
        }
        index = cursor - 1;
        for (let toolIdx = 0; toolIdx < toolCalls.length; toolIdx += 1) {
          const call = toolCalls[toolIdx]!;
          const resultStep = results[toolIdx];
          const status = mapTranscriptToolStatus(resultStep, finalize);
          const errorText = resultStep?.error?.trim();
          const contentText = cleanToolResultContent(resultStep?.content);
          const rawOutput =
            status === "failed"
              ? errorText || contentText
              : (contentText ?? (errorText || undefined));
          const toolCreatedAt = resultStep?.created_at ?? createdAt;
          entries.push({
            ...(toolCreatedAt ? { createdAt: toolCreatedAt } : {}),
            itemId: `${prefix}step:${step.step_index}:tool:${toolIdx}`,
            kind: "tool",
            name: call.name.trim(),
            ...(rawOutput ? { output: capText(rawOutput, maxToolOutputChars) } : {}),
            status,
          });
        }
      }
      continue;
    }
    if (step.status?.trim().toUpperCase() === "ERROR") {
      const message = (step.error ?? cleanToolResultContent(step.content) ?? "").trim();
      if (message) {
        entries.push({
          ...(createdAt ? { createdAt } : {}),
          itemId: `${prefix}step:${step.step_index}:error`,
          kind: "error",
          message: capText(message, maxErrorChars),
        });
      }
    }
  }

  return entries;
}

async function readTranscriptTail(
  profileRoot: string,
  conversationId: string,
  maxBytes: number = maxTranscriptReadBytes,
): Promise<{ readonly contents: string; readonly truncated: boolean } | undefined> {
  const entry = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  if (!entry) return undefined;
  const handle = await open(entry.path, fsConstants.O_RDONLY | noFollowFlag());
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const tailOffset = Math.max(0, info.size - maxBytes);
    const readOffset = Math.max(0, tailOffset - 1);
    const buffer = Buffer.alloc(info.size - readOffset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readOffset);
    const slice = buffer.subarray(0, bytesRead);
    let start = 0;
    if (tailOffset > 0) {
      const newline = slice.indexOf(10);
      if (newline === -1) return { contents: "", truncated: true };
      start = newline + 1;
    }
    return { contents: slice.toString("utf8", start), truncated: tailOffset > 0 };
  } finally {
    await handle.close();
  }
}

/** Reads the most recent model name reported in a session's `transcript.jsonl`. */
export async function readAntigravityExecutedModel(input: {
  readonly profileDirectory: string | undefined;
  readonly sessionId: string;
}): Promise<string | undefined> {
  if (!input.profileDirectory || !safeSessionIdPattern.test(input.sessionId)) return undefined;
  const root = await antigravityProfileRoot(input.profileDirectory);
  if (!root) return undefined;
  const tail = await readTranscriptTail(root, input.sessionId).catch(() => undefined);
  if (!tail || tail.contents.length === 0) return undefined;
  const lines = tail.contents.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    try {
      const parsed = TranscriptLineSchema.safeParse(JSON.parse(line));
      if (!parsed.success) continue;
      if (parsed.data.type === "USER_INPUT") return undefined;
      const model = parsed.data.type === "PLANNER_RESPONSE" ? parsed.data.model?.trim() : undefined;
      if (model) return model;
    } catch {
      // Ignore malformed lines.
    }
  }
  return undefined;
}

/** Reads disk swarm members for a root Antigravity session. */
export async function readAntigravitySwarmMembers(input: {
  readonly profileDirectory: string | undefined;
  readonly rootSessionId: string;
}): Promise<ReadonlyMap<string, AntigravitySwarmDiskMember>> {
  const result = new Map<string, AntigravitySwarmDiskMember>();
  if (!input.profileDirectory || !safeSessionIdPattern.test(input.rootSessionId)) return result;
  const root = await antigravityProfileRoot(input.profileDirectory);
  if (!root) return result;
  const entry = await antigravityManagedPath(
    root,
    ["antigravity-acp", "brain", input.rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (!entry || entry.info.size > maxManagedFileBytes) return result;
  const raw = await readFile(entry.path, "utf8").catch(() => undefined);
  if (!raw) return result;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return result;
  }
  const parsed = SwarmMembersFileSchema.safeParse(parsedJson);
  if (!parsed.success || !parsed.data.members) return result;
  for (const [name, member] of Object.entries(parsed.data.members)) {
    const conversationId = member.conversation_id;
    if (
      !conversationId ||
      conversationId === input.rootSessionId ||
      !safeSessionIdPattern.test(conversationId)
    ) {
      continue;
    }
    const role = member.role ?? "worker";
    if (role === "coordinator") continue;
    const killed =
      member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED";
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED";
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything";
    const working =
      !killed &&
      member.wake_mode === "working" &&
      (member.desired_state === undefined || member.desired_state === "RUNNING") &&
      (member.phase === undefined || member.phase === "RUNNING");
    result.set(conversationId, { conversationId, killed, name, parked, role, stopped, working });
  }
  return result;
}

/** Lists live detached child conversation IDs for a root Antigravity session. */
export async function listAntigravityDetachedChildren(input: {
  readonly profileDirectory: string | undefined;
  readonly rootSessionId: string;
}): Promise<
  readonly { readonly conversationId: string; readonly role?: string; readonly state?: string }[]
> {
  if (!input.profileDirectory || !safeSessionIdPattern.test(input.rootSessionId)) return [];
  const root = await antigravityProfileRoot(input.profileDirectory);
  if (!root) return [];
  const dir = await antigravityManagedPath(
    root,
    ["antigravity-acp", "brain", input.rootSessionId, ".system_generated", "subagents"],
    "directory",
  );
  if (!dir) return [];
  const files = (await readdir(dir.path).catch(() => [])).filter(
    (name) => name.endsWith(".json") && safeSessionIdPattern.test(name.slice(0, -5)),
  );
  if (files.length > maxDetachedChildren) return [];
  const children: {
    readonly conversationId: string;
    readonly role?: string;
    readonly state?: string;
  }[] = [];
  for (const file of files) {
    const conversationId = file.slice(0, -5);
    const entry = await antigravityManagedPath(
      root,
      ["antigravity-acp", "brain", input.rootSessionId, ".system_generated", "subagents", file],
      "file",
    );
    if (!entry || entry.info.size > maxManagedFileBytes) continue;
    const raw = await readFile(entry.path, "utf8").catch(() => undefined);
    if (!raw) continue;
    try {
      const parsed = DetachedSubagentSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) continue;
      if (parsed.data.conversationId && parsed.data.conversationId !== conversationId) continue;
      children.push({
        conversationId,
        ...(parsed.data.subagentDescriptor?.role
          ? { role: parsed.data.subagentDescriptor.role }
          : {}),
        ...(parsed.data.state ? { state: parsed.data.state } : {}),
      });
    } catch {
      // Ignore malformed subagent descriptors.
    }
  }
  return children;
}

/** Parses a JSON string or record payload safely when extracting child outputs. */
export function parseJsonRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
