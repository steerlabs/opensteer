import { isRecord } from "@opensteer/shared/isRecord";
import { z } from "zod";
import { OpencodeProtocolError } from "./failures.js";

export const dictionary = z.record(z.string(), z.unknown());
const id = z.string().min(1);
const session = z.looseObject({ sessionID: id });
const message = session.extend({ assistantMessageID: id });
const block = message.extend({ ordinal: z.number().int().nonnegative() });
const call = message.extend({ id });
const outcome = z.enum(["succeeded", "failed", "interrupted"]);
const compactionReason = z.enum(["auto", "manual"]);

export const structuredError = z.looseObject({
  type: z.string(),
  message: z.string(),
  status: z.number().optional(),
  retryAfterMs: z.number().optional(),
  response: z.looseObject({ body: z.string().optional() }).optional(),
});
export type StructuredError = z.infer<typeof structuredError>;

export const tokens = z.looseObject({
  input: z.number(),
  output: z.number(),
  reasoning: z.number(),
  cache: z.looseObject({ read: z.number(), write: z.number() }),
});
export type Tokens = z.infer<typeof tokens>;

export const modelRef = z.looseObject({ providerID: id, id, variant: z.string().optional() });
export type ModelRef = z.infer<typeof modelRef>;

export const modelInfo = modelRef.extend({
  name: z.string().optional(),
  family: z.string().optional(),
  enabled: z.boolean().optional(),
  status: z.string().optional(),
  time: z.looseObject({ released: z.number().optional() }).optional(),
  cost: z.array(z.looseObject({ input: z.number(), output: z.number() })).optional(),
  variants: z.array(z.looseObject({ id })).optional(),
  capabilities: z.looseObject({ input: z.array(z.string()).optional() }).optional(),
  limit: z
    .looseObject({ context: z.number().optional(), output: z.number().optional() })
    .optional(),
});
export type ModelInfo = z.infer<typeof modelInfo>;

export const credential = z.looseObject({
  id,
  integrationID: id,
  active: z.boolean(),
  value: z.looseObject({ type: z.string(), key: z.string().optional() }),
});

export const permissionRule = z.looseObject({
  action: z.string(),
  resource: z.string(),
  effect: z.enum(["allow", "deny", "ask"]),
});

export const sessionInfo = z.looseObject({
  id,
  parentID: id.optional(),
  model: modelRef.optional(),
  permissions: z.array(permissionRule).optional(),
  outcome: outcome.optional(),
});

export const permissionRequest = session.extend({
  id,
  action: id,
  resources: z.array(z.string()),
  metadata: dictionary.optional(),
  source: z
    .looseObject({ type: z.string(), messageID: id.optional(), id: id.optional() })
    .optional(),
});
export type PermissionRequest = z.infer<typeof permissionRequest>;

const formField = z.looseObject({
  key: id,
  title: z.string().optional(),
  description: z.string().optional(),
  type: z.string(),
  options: z
    .array(
      z.looseObject({ value: z.string(), label: z.string(), description: z.string().optional() }),
    )
    .optional(),
  custom: z.boolean().optional(),
});
export const form = session.extend({
  id,
  title: z.string(),
  fields: z.array(formField),
  metadata: dictionary.optional(),
});
export type OpencodeForm = z.infer<typeof form>;

export const job = session.extend({
  id,
  kind: id,
  status: id,
  title: z.string().optional(),
  time: z.looseObject({ started: z.number(), completed: z.number().optional() }),
  childSessionID: id.optional(),
  path: z.string().optional(),
  description: z.string().optional(),
});
export type OpencodeJob = z.infer<typeof job>;

const retry = z.looseObject({ attempt: z.number().int(), at: z.number(), error: structuredError });
const usage = { tokens: tokens.optional(), cost: z.number().optional() };
export const toolContent = z.looseObject({
  type: id,
  text: z.string().optional(),
  uri: z.string().optional(),
  mime: z.string().optional(),
  name: z.string().nullish(),
});
export type ToolContent = z.infer<typeof toolContent>;
const inboxPayload = z.looseObject({
  metadata: dictionary.optional(),
  text: z.string().optional(),
});
export const inbox = z.looseObject({ id, type: id, payload: inboxPayload.optional() });

const envelope = z.looseObject({
  id: id.optional(),
  created: z.number().optional(),
  durable: z.looseObject({ aggregateID: id, seq: z.number().int() }).optional(),
});
function event<T extends string, S extends z.ZodType>(type: T, data: S) {
  return envelope.extend({ type: z.literal(type), data });
}

const known = z.discriminatedUnion("type", [
  event(
    "shell.exited",
    z.looseObject({ id, status: z.string(), exit: z.number().int().optional() }),
  ),
  event("shell.deleted", z.looseObject({ id })),
  event("server.connected", z.looseObject({ stream: id })),
  event("session.created", session.extend({ parentID: id.optional() })),
  event("session.execution.started", session),
  event("session.execution.succeeded", session),
  event("session.execution.failed", session.extend({ error: structuredError })),
  event("session.execution.interrupted", session.extend({ reason: z.string() })),
  event("session.inbox.enqueued", session.extend({ inboxID: id, item: inbox.omit({ id: true }) })),
  event("session.inbox.delivered", session.extend({ inboxID: id })),
  event("session.inbox.cancelled", session.extend({ inboxID: id })),
  event("session.step.started", message.extend({ model: modelRef })),
  event("session.step.ended", message.extend(usage)),
  event("session.step.failed", message.extend({ ...usage, error: structuredError })),
  event("session.text.started", block),
  event("session.reasoning.started", block),
  event("session.text.delta", block.extend({ delta: z.string() })),
  event("session.reasoning.delta", block.extend({ delta: z.string() })),
  event("session.text.ended", block.extend({ text: z.string() })),
  event("session.reasoning.ended", block.extend({ text: z.string() })),
  event("session.tool.input.started", call.extend({ name: id })),
  event("session.tool.called", call.extend({ input: dictionary })),
  event("session.tool.progress", call.extend({ metadata: dictionary.optional() })),
  event(
    "session.tool.success",
    call.extend({ content: z.array(toolContent), metadata: dictionary.optional() }),
  ),
  event(
    "session.tool.failed",
    call.extend({ error: structuredError, metadata: dictionary.optional() }),
  ),
  event("session.retry.scheduled", message.extend(retry.shape)),
  event(
    "session.compaction.started",
    session.extend({ reason: compactionReason.optional(), inputID: id.optional() }),
  ),
  event("session.compaction.delta", session.extend({ text: z.string() })),
  event(
    "session.compaction.ended",
    session.extend({
      reason: compactionReason.optional(),
      text: z.string(),
      model: modelRef.optional(),
      ...usage,
    }),
  ),
  event(
    "session.compaction.failed",
    session.extend({
      reason: compactionReason.optional(),
      error: structuredError,
      inputID: id.optional(),
      ...usage,
    }),
  ),
  event("permission.asked", permissionRequest),
  event("permission.replied", session.extend({ requestID: id })),
  event("form.created", z.looseObject({ form })),
  event("form.replied", z.looseObject({ id })),
  event("form.cancelled", z.looseObject({ id })),
  event("experimental.job.updated", z.looseObject({ info: job })),
]);
export type OpencodeEvent = z.infer<typeof known>;

export const opencodeEventTypes = known.options
  .map((option) => option.shape.type.value)
  .filter((type) => type !== "server.connected");
const terminalTypes = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);
const minimalEvent = z.looseObject({ type: id, data: session.optional() });

export function decodeEvent(
  raw: string,
):
  | { kind: "event"; event: OpencodeEvent }
  | { kind: "unreadable-terminal" | "unreadable-started"; sessionID: string; type: string }
  | { kind: "skip"; type?: string; issue: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: "skip", issue: "Invalid JSON" };
  }
  const parsed = known.safeParse(value);
  if (parsed.success) return { kind: "event", event: parsed.data };
  const basic = minimalEvent.safeParse(value);
  if (basic.success && basic.data.data) {
    const { type, data } = basic.data;
    if (type === "session.execution.started")
      return { kind: "unreadable-started", sessionID: data.sessionID, type };
    if (terminalTypes.has(type))
      return { kind: "unreadable-terminal", sessionID: data.sessionID, type };
  }
  const type = z.looseObject({ type: id }).safeParse(value);
  return {
    kind: "skip",
    ...(type.success ? { type: type.data.type } : {}),
    issue: "Unknown event or invalid event shape",
  };
}

/**
 * Normalizes OpenCode 2 compaction history records whose server version omits
 * `recent` on `running`/`completed` compaction messages (port of T3 Code's
 * `fillCompactionRecent`).
 */
export function fillCompactionRecent(item: unknown): unknown {
  if (!isRecord(item)) return item;
  if (
    item.type === "compaction" &&
    (item.status === "running" || item.status === "completed") &&
    !("recent" in item)
  ) {
    const metadata = isRecord(item.metadata) ? item.metadata : undefined;
    const recent = typeof metadata?.recent === "string" ? metadata.recent : "";
    return { ...item, recent };
  }
  return item;
}

const historyContent = z.looseObject({
  type: id,
  id: id.optional(),
  name: id.optional(),
  text: z.string().optional(),
  time: z.looseObject({ completed: z.number().optional() }).optional(),
  state: z
    .looseObject({
      status: id,
      input: dictionary.optional(),
      content: z.array(toolContent).optional(),
      metadata: dictionary.optional(),
      error: structuredError.optional(),
    })
    .optional(),
});

export const historyMessage = z
  .looseObject({
    id,
    type: z.enum([
      "assistant",
      "user",
      "idle",
      "synthetic",
      "compaction",
      "shell",
      "skill",
      "system",
      "location-switched",
      "model-switched",
      "agent-switched",
    ]),
    time: z.looseObject({ created: z.number(), completed: z.number().optional() }),
    metadata: dictionary.optional(),
    text: z.string().optional(),
    summary: z.string().optional(),
    recent: z.string().optional(),
    status: z.string().optional(),
    content: z.array(historyContent).optional(),
    outcome: outcome.optional(),
    reason: z.string().optional(),
    error: structuredError.optional(),
    retry: retry.optional(),
    ...usage,
  })
  .superRefine((value, ctx) => {
    if (
      (value.type === "idle" && !value.outcome) ||
      (value.type === "assistant" && !value.content)
    ) {
      ctx.addIssue({ code: "custom", message: "Incomplete execution history" });
    }
  });
export type HistoryMessage = z.infer<typeof historyMessage>;
export const historyClockSkewGraceMs = 5_000;

export interface SkippedHistoryItem {
  readonly index: number;
  readonly id?: string;
  readonly type?: string;
  readonly issue: string;
}

const rawHistoryPageEnvelope = z.looseObject({
  data: z.array(z.unknown()),
  cursor: z.looseObject({ next: z.string().nullish() }),
});

export function parseHistoryPage(
  value: unknown,
  onSkipped?: (item: SkippedHistoryItem) => void,
): {
  readonly data: HistoryMessage[];
  readonly cursor: { readonly next?: string | null | undefined };
} {
  const envelopeResult = rawHistoryPageEnvelope.safeParse(value);
  if (!envelopeResult.success) {
    throw new OpencodeProtocolError("OpenCode returned an invalid GET /message response");
  }
  const messages: HistoryMessage[] = [];
  for (const [index, rawItem] of envelopeResult.data.data.entries()) {
    const normalized = fillCompactionRecent(rawItem);
    const parsed = historyMessage.safeParse(normalized);
    if (parsed.success) {
      messages.push(parsed.data);
      continue;
    }
    const itemRecord = isRecord(rawItem) ? rawItem : undefined;
    const itemId = typeof itemRecord?.id === "string" ? itemRecord.id : undefined;
    const itemType = typeof itemRecord?.type === "string" ? itemRecord.type : undefined;
    const issue = parsed.error.issues[0]?.message ?? "Invalid history message shape";
    onSkipped?.({
      index,
      ...(itemId ? { id: itemId } : {}),
      ...(itemType ? { type: itemType } : {}),
      issue,
    });
  }
  return {
    data: messages,
    cursor: envelopeResult.data.cursor,
  };
}

export const historyPage = rawHistoryPageEnvelope.transform((envelope) =>
  parseHistoryPage(envelope),
);

export function parseOpencode<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new OpencodeProtocolError(`OpenCode returned an invalid ${label} response`);
  return result.data;
}
