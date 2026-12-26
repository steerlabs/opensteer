import {
  requestChoiceTextMaxLength,
  requestTextMaxLength,
  type RequestFormAnswers,
  type RequestFormField,
} from "@opensteer/core";
import {
  parseElicitationForm,
  untitledQuestionTitle,
  type ElicitationForm,
} from "@opensteer/harness";
import {
  type AcpElicitationRequest,
  type AcpPermissionQuestion,
  type AcpPermissionRequest,
} from "@opensteer/harness-acp";
import { isRecord } from "@opensteer/shared/isRecord";

const maxFormFields = 16;
const maxFormChoices = 100;
const askQuestionIdPattern = /^q(\d+)(?:_other)?$/u;
const genericAntigravityMessage = /^The agent has (?:a question|\d+ questions)\.$/u;

function boundText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

function questionOrdinal(id: string): number | null {
  const match = askQuestionIdPattern.exec(id);
  return match ? Number(match[1]) : null;
}

function isOtherField(value: unknown, required: ReadonlySet<string>, id: string): boolean {
  return !required.has(id) && isRecord(value) && value.type === "string" && value.title === "Other";
}

/**
 * Antigravity's `ask_question` encodes each question `N` as:
 *  - `qN` (`oneOf` single-select or `items.anyOf` multi-select) with the question in `title`
 *  - `qN_other` (`type: "string"`, `title: "Other"`) for free-form text
 *  - or `qN_other` alone when a question has no options
 *  - with map keys serialized in lexical order (`q1`, `q10`, `q2`) and a boilerplate count message.
 */
export function extractAntigravityElicitationForm(
  request: AcpElicitationRequest,
): ElicitationForm | undefined {
  if (
    request.mode !== "form" ||
    !isRecord(request.requestedSchema) ||
    !isRecord(request.requestedSchema.properties)
  ) {
    return undefined;
  }
  const properties = request.requestedSchema.properties;
  const required = new Set(
    Array.isArray(request.requestedSchema.required)
      ? request.requestedSchema.required.filter((key): key is string => typeof key === "string")
      : [],
  );
  // Allow >16 fields before folding multi-select `qN_other` pairs, then enforce the 16-field limit.
  const base = parseElicitationForm(request.requestedSchema, request.message, {
    foldOther: true,
    maxFields: maxFormFields * 2,
  });
  if (!base) return undefined;

  // `parseElicitationForm` already folds single-select `qN` + `qN_other`; fold multi-select too.
  const multiSelectValues = new Map<string, ReadonlySet<string>>();
  for (const field of base.fields) {
    const companionId = `${field.id}_other`;
    if (field.multiSelect && isOtherField(properties[companionId], required, companionId)) {
      multiSelectValues.set(field.id, new Set((field.choices ?? []).map((choice) => choice.value)));
    }
  }
  const foldedMultiOther = new Set([...multiSelectValues.keys()].map((id) => `${id}_other`));
  const visible = base.fields.filter((field) => !foldedMultiOther.has(field.id));
  if (visible.length === 0 || visible.length > maxFormFields) return undefined;

  const ordinals = visible.map((field) => questionOrdinal(field.id));
  const ordered = ordinals.every((ordinal) => ordinal !== null)
    ? [...visible].sort((left, right) => questionOrdinal(left.id)! - questionOrdinal(right.id)!)
    : visible;

  const fields: RequestFormField[] = ordered.map((field) =>
    multiSelectValues.has(field.id) ? { ...field, custom: true } : field,
  );

  const title = genericAntigravityMessage.test(request.message.trim())
    ? untitledQuestionTitle
    : undefined;

  return {
    ...(title !== undefined ? { title } : {}),
    fields,
    respond: (answers: RequestFormAnswers) => {
      const prepared: Record<string, string[]> = { ...answers };
      for (const [id, offered] of multiSelectValues) {
        if (!Object.hasOwn(answers, id)) continue;
        const values = answers[id]!;
        const extra = values.filter((item) => !offered.has(item));
        if (extra.length === 0) continue;
        const selected = values.filter((item) => offered.has(item));
        if (selected.length > 0) prepared[id] = selected;
        else delete prepared[id];
        prepared[`${id}_other`] = [extra.join("\n")];
      }
      return base.respond(prepared);
    },
  };
}

/**
 * Antigravity sends some native choice prompts over `session/request_permission`
 * with `toolCallId` prefixed `interaction_`; route them to the question card
 * rather than presenting them as medium-risk tool approvals.
 */
export function extractAntigravityPermissionQuestion(
  request: AcpPermissionRequest,
): AcpPermissionQuestion | undefined {
  if (
    !request.toolCall.id.startsWith("interaction_") ||
    request.options.length === 0 ||
    request.options.length > maxFormChoices
  ) {
    return undefined;
  }
  const seenIds = new Set<string>();
  const choices: NonNullable<RequestFormField["choices"]> = [];
  for (const option of request.options) {
    const id = option.id;
    if (id.trim().length === 0 || id.length > requestChoiceTextMaxLength || seenIds.has(id)) {
      return undefined;
    }
    seenIds.add(id);
    const label = boundText(option.label.trim() || id, requestChoiceTextMaxLength);
    choices.push({ label, value: id });
  }
  const prompt = boundText(
    request.toolCall.title?.trim() || "Choose an option.",
    requestTextMaxLength,
  );
  const field: RequestFormField = {
    choices,
    custom: false,
    id: request.toolCall.id,
    multiSelect: false,
    prompt,
    secret: false,
  };
  return {
    field,
    respond: (answers) => {
      const values = Object.hasOwn(answers, field.id) ? answers[field.id] : undefined;
      if (!values || values.length !== 1) return null;
      const chosen = values[0]!;
      const exact = request.options.find((option) => option.id === chosen);
      if (exact) return exact.id;
      const byLabel = choices.filter((choice) => choice.label === chosen);
      return byLabel.length === 1 ? byLabel[0]!.value : null;
    },
    title: untitledQuestionTitle,
  };
}
