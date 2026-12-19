// Provider-specific ACP fields adapted from T3 Code's devinAcp and droidAcp.
// Select these only by registry identity. Local aliases are arbitrary names.
import { isRecord } from "@opensteer/shared/isRecord";
import { normalizeAcpUpdate } from "../adapter.js";
import { parseElicitationForm } from "../elicitation-form.js";
import type { RequestFormField } from "@opensteer/core";
import type {
  AcpElicitationForm,
  AcpElicitationRequest,
  AcpNormalizedUpdate,
  AcpToolCall,
} from "../types.js";

/** Client capability metadata enabling Devin subagent and message-grouping hooks. */
export const devinClientMetadata = {
  "cognition.ai/messageGrouping": true,
  "cognition.ai/subagentSupport": true,
} as const;

export function devinUpdates(update: unknown): readonly AcpNormalizedUpdate[] {
  if (!isRecord(update) || !isRecord(update._meta)) return normalizeAcpUpdate(update);
  const meta = update._meta;
  const context = meta["cognition.ai/subagent_context"];
  const parent = isRecord(context) ? context.parentAgentId : undefined;
  const messageId = meta["cognition.ai/streamingMessageId"];
  const title = meta["cognition.ai/inferenceToolName"];
  return normalizeAcpUpdate(update).map((entry) => {
    const node = typeof parent === "string" && parent !== "root" ? { nodeKey: parent } : {};
    if (
      entry.kind === "tool" &&
      typeof title === "string" &&
      (!entry.toolCall.title || entry.toolCall.title === "Tool")
    )
      return { ...entry, ...node, toolCall: { ...entry.toolCall, title } };
    if ((entry.kind === "assistant" || entry.kind === "thought") && typeof messageId === "string")
      return { ...entry, ...node, messageId };
    return { ...entry, ...node };
  });
}

export function devinTasks(call: AcpToolCall): AcpNormalizedUpdate[] {
  const start = call.meta?.["cognition.ai/subagent_started"];
  const end = call.meta?.["cognition.ai/subagent_completed"];
  const data = isRecord(end) ? end : start;
  if (!isRecord(data) || typeof data.agentId !== "string" || !data.agentId) return [];
  return [
    {
      kind: "subagent",
      key: data.agentId,
      sessionReference: data.agentId,
      originCallId: call.id,
      state: isRecord(end) ? (end.success === false ? "failed" : "completed") : "started",
      ...(typeof data.title === "string" ? { title: data.title } : {}),
      ...(typeof data.task === "string" ? { prompt: data.task } : {}),
      ...(typeof data.model === "string" ? { model: data.model } : {}),
      ...(typeof data.summary === "string" ? { result: data.summary } : {}),
    },
  ];
}

/** Droid requires the literal "other" selection as well as its free-text companion. */
export function droidForm(request: AcpElicitationRequest): AcpElicitationForm | undefined {
  const schema = request.requestedSchema;
  if (
    request.mode !== "form" ||
    !isRecord(schema) ||
    !isRecord(schema.properties) ||
    !Array.isArray(schema.required)
  )
    return;
  const { properties, required } = schema;
  if (
    !required.length ||
    Object.keys(properties).length !== required.length * 2 ||
    new Set(required).size !== required.length
  )
    return;
  const form = parseElicitationForm(schema, request.message, { maxFields: 32 });
  if (!form || form.fields.length !== required.length * 2 || required.length > 16) return;
  const fields: RequestFormField[] = [];
  for (const id of required) {
    if (typeof id !== "string" || !/^question_[1-9]\d*$/u.test(id)) return;
    const field = form.fields.find((f) => f.id === id);
    const companion = properties[id + "_other"];
    if (
      !field?.choices ||
      field.multiSelect ||
      !isRecord(companion) ||
      companion.type !== "string" ||
      companion.format === "password"
    )
      return;
    const choices = field.choices.filter((c) => c.value !== "other");
    if (
      !choices.length ||
      choices.length === field.choices.length ||
      !choices.every((c) => /^option_\d+$/u.test(c.value))
    )
      return;
    fields.push({ ...field, choices, custom: true });
  }
  return {
    fields,
    respond(answers) {
      const content: Record<string, string[]> = {};
      for (const field of fields) {
        const values = answers[field.id];
        const value = values?.[0];
        if (!value?.trim() || values?.length !== 1) return { action: "cancel" };
        if (field.choices?.some((c) => c.value === value)) content[field.id] = [value];
        else {
          content[field.id] = ["other"];
          content[field.id + "_other"] = [value];
        }
      }
      return form.respond(content);
    },
  };
}
