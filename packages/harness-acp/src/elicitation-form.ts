import {
  requestChoiceTextMaxLength,
  requestTextMaxLength,
  type RequestFormAnswers,
  type RequestFormField,
} from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import type { AcpElicitationContentValue, AcpElicitationForm } from "./types.js";

/** Stock title shared by native question cards so a lone question becomes its own heading. */
export const untitledAcpQuestionTitle = "More information needed";

const maxFormFields = 16;
const maxFormChoices = 100;
const maxIdentifierLength = 512;

type FormChoice = NonNullable<RequestFormField["choices"]>[number];

type ParsedFieldSpec =
  | {
      readonly allowsEmpty: boolean;
      readonly kind: "text";
      readonly maxLength: number;
      readonly minLength: number;
      readonly secret: boolean;
    }
  | {
      readonly exclusiveMaximum?: number;
      readonly exclusiveMinimum?: number;
      readonly integer: boolean;
      readonly kind: "number";
      readonly maximum?: number;
      readonly minimum?: number;
    }
  | { readonly kind: "boolean" }
  | { readonly kind: "choice"; readonly wireToSchema: ReadonlyMap<string, string> }
  | {
      readonly kind: "multiChoice";
      readonly wireToSchema: ReadonlyMap<string, string>;
      readonly minItems: number;
      readonly maxItems: number;
    };

export interface ParsedElicitationForm extends AcpElicitationForm {
  /**
   * Maps Opensteer form answers into typed ACP elicitation content. Unknown keys
   * and invalid values fail closed; returns undefined when a required field has no
   * valid answer.
   */
  readonly content: (
    answers: RequestFormAnswers,
  ) => Record<string, AcpElicitationContentValue> | undefined;
}

function trimmedText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function boundText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

function isValidFieldId(id: string): boolean {
  return (
    id.length >= 1 &&
    id.length <= maxIdentifierLength &&
    id.trim() === id &&
    !id.includes("\0") &&
    id !== "__proto__"
  );
}

function requiredIds(schema: Readonly<Record<string, unknown>> | undefined): ReadonlySet<string> {
  return new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((key): key is string => typeof key === "string")
      : [],
  );
}

/**
 * Builds Opensteer choices + lossless wire->schema value map. Opensteer's choice
 * wire schema requires non-empty `value` (`minLength: 1`, `maxLength: 2000`), so
 * empty-string or oversized schema values get a unique internal token mapped back
 * to the exact schema string on response.
 */
function buildChoiceMapping(
  rawChoices: readonly {
    readonly description?: string;
    readonly label: string;
    readonly schemaValue: string;
  }[],
): { readonly choices: FormChoice[]; readonly wireToSchema: Map<string, string> } | undefined {
  if (rawChoices.length === 0 || rawChoices.length > maxFormChoices) return undefined;
  const seenSchemaValues = new Set<string>();
  const unique: (typeof rawChoices)[number][] = [];
  for (const choice of rawChoices) {
    if (seenSchemaValues.has(choice.schemaValue)) continue;
    seenSchemaValues.add(choice.schemaValue);
    unique.push(choice);
  }
  const usedWireValues = new Set<string>();
  for (const choice of unique) {
    if (choice.schemaValue.length >= 1 && choice.schemaValue.length <= requestChoiceTextMaxLength) {
      usedWireValues.add(choice.schemaValue);
    }
  }
  let tokenCounter = 1;
  const nextWireToken = (): string => {
    while (true) {
      const candidate = `__acp_option_${tokenCounter++}__`;
      if (!usedWireValues.has(candidate)) {
        usedWireValues.add(candidate);
        return candidate;
      }
    }
  };
  const choices: FormChoice[] = [];
  const wireToSchema = new Map<string, string>();
  for (const choice of unique) {
    const label = boundText(choice.label, requestChoiceTextMaxLength);
    if (label.length === 0) return undefined;
    const wireValue =
      choice.schemaValue.length >= 1 && choice.schemaValue.length <= requestChoiceTextMaxLength
        ? choice.schemaValue
        : nextWireToken();
    const description =
      choice.description !== undefined && choice.description !== label
        ? boundText(choice.description, requestChoiceTextMaxLength)
        : undefined;
    wireToSchema.set(wireValue, choice.schemaValue);
    choices.push({
      ...(description ? { description } : {}),
      label,
      value: wireValue,
    });
  }
  return { choices, wireToSchema };
}

function enumOptions(
  entries: unknown,
  enumNames?: unknown,
): { readonly choices: FormChoice[]; readonly wireToSchema: Map<string, string> } | undefined {
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    entries.length > maxFormChoices ||
    !entries.every((value): value is string => typeof value === "string")
  ) {
    return undefined;
  }
  const names = Array.isArray(enumNames) ? enumNames : [];
  const counts = new Map<string, number>();
  for (const value of entries) {
    const key = value.trim();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const initial = entries.map((schemaValue, index) => {
    const named = trimmedText(names[index]);
    if (named !== undefined) return { label: named, schemaValue };
    const plain = schemaValue.trim();
    const label = plain !== "" && counts.get(plain) === 1 ? plain : JSON.stringify(schemaValue);
    return { label, schemaValue };
  });
  // A quoted fallback can collide with a literal label; quote every unnamed value in that case.
  const distinctLabels = new Set(initial.map((option) => option.label)).size === initial.length;
  const normalized = distinctLabels
    ? initial
    : initial.map((option) => ({ ...option, label: JSON.stringify(option.schemaValue) }));
  return buildChoiceMapping(normalized);
}

function titledOptions(
  entries: unknown,
): { readonly choices: FormChoice[]; readonly wireToSchema: Map<string, string> } | undefined {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > maxFormChoices) {
    return undefined;
  }
  const rawChoices: {
    readonly description?: string;
    readonly label: string;
    readonly schemaValue: string;
  }[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.const !== "string") return undefined;
    const label =
      trimmedText(entry.title) ?? trimmedText(entry.const) ?? JSON.stringify(entry.const);
    const description = trimmedText(entry.description);
    rawChoices.push({
      ...(description ? { description } : {}),
      label,
      schemaValue: entry.const,
    });
  }
  return buildChoiceMapping(rawChoices);
}

function parseOptionalNonNegativeInteger(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function parseOptionalFiniteNumber(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

function isSatisfiableNumberRange(
  integer: boolean,
  bounds: {
    readonly exclusiveMaximum?: number;
    readonly exclusiveMinimum?: number;
    readonly maximum?: number;
    readonly minimum?: number;
  },
): boolean {
  const { exclusiveMaximum, exclusiveMinimum, maximum, minimum } = bounds;
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) return false;
  if (exclusiveMinimum !== undefined && maximum !== undefined && exclusiveMinimum >= maximum) {
    return false;
  }
  if (minimum !== undefined && exclusiveMaximum !== undefined && minimum >= exclusiveMaximum) {
    return false;
  }
  if (
    exclusiveMinimum !== undefined &&
    exclusiveMaximum !== undefined &&
    exclusiveMinimum >= exclusiveMaximum
  ) {
    return false;
  }
  if (!integer) return true;
  const lower = Math.max(
    minimum !== undefined ? Math.ceil(minimum) : -Infinity,
    exclusiveMinimum !== undefined ? Math.floor(exclusiveMinimum) + 1 : -Infinity,
  );
  const upper = Math.min(
    maximum !== undefined ? Math.floor(maximum) : Infinity,
    exclusiveMaximum !== undefined ? Math.ceil(exclusiveMaximum) - 1 : Infinity,
  );
  return lower <= upper;
}

function matchesNumberBounds(
  value: number,
  spec: Extract<ParsedFieldSpec, { readonly kind: "number" }>,
): boolean {
  if (spec.minimum !== undefined && value < spec.minimum) return false;
  if (spec.maximum !== undefined && value > spec.maximum) return false;
  if (spec.exclusiveMinimum !== undefined && value <= spec.exclusiveMinimum) return false;
  if (spec.exclusiveMaximum !== undefined && value >= spec.exclusiveMaximum) return false;
  return true;
}

function parseField(
  property: Readonly<Record<string, unknown>>,
): { readonly choices?: FormChoice[]; readonly spec: ParsedFieldSpec } | undefined {
  switch (property.type) {
    case "string": {
      // ACP treats null `enum`/`oneOf` the same as omitted.
      if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
        const minLength = parseOptionalNonNegativeInteger(property.minLength);
        const maxLength = parseOptionalNonNegativeInteger(property.maxLength);
        if (minLength === null || maxLength === null) return undefined;
        const resolvedMin = minLength ?? 0;
        const resolvedMax = maxLength ?? Infinity;
        if (resolvedMin > resolvedMax) return undefined;
        return {
          spec: {
            allowsEmpty: resolvedMin === 0,
            kind: "text",
            maxLength: resolvedMax,
            minLength: resolvedMin,
            secret: property.format === "password",
          },
        };
      }
      const mapped = Array.isArray(property.oneOf)
        ? titledOptions(property.oneOf)
        : enumOptions(property.enum, property.enumNames);
      return mapped
        ? { choices: mapped.choices, spec: { kind: "choice", wireToSchema: mapped.wireToSchema } }
        : undefined;
    }
    case "array": {
      const items = isRecord(property.items) ? property.items : undefined;
      const mapped =
        items?.type === "string"
          ? enumOptions(items.enum, items.enumNames)
          : items !== undefined && items.type === undefined
            ? titledOptions(items.anyOf)
            : undefined;
      if (!mapped) return undefined;
      const minItems =
        typeof property.minItems === "number" &&
        Number.isInteger(property.minItems) &&
        property.minItems >= 0
          ? property.minItems
          : 0;
      const maxItems =
        typeof property.maxItems === "number" &&
        Number.isInteger(property.maxItems) &&
        property.maxItems >= 0
          ? property.maxItems
          : Infinity;
      if (maxItems === 0 || minItems > maxItems || minItems > mapped.wireToSchema.size) {
        return undefined;
      }
      return {
        choices: mapped.choices,
        spec: {
          kind: "multiChoice",
          maxItems,
          minItems,
          wireToSchema: mapped.wireToSchema,
        },
      };
    }
    case "boolean":
      return {
        choices: [
          { label: "Yes", value: "true" },
          { label: "No", value: "false" },
        ],
        spec: { kind: "boolean" },
      };
    case "number":
    case "integer": {
      const integer = property.type === "integer";
      const minimum = parseOptionalFiniteNumber(property.minimum);
      const maximum = parseOptionalFiniteNumber(property.maximum);
      const exclusiveMinimum = parseOptionalFiniteNumber(property.exclusiveMinimum);
      const exclusiveMaximum = parseOptionalFiniteNumber(property.exclusiveMaximum);
      if (
        minimum === null ||
        maximum === null ||
        exclusiveMinimum === null ||
        exclusiveMaximum === null
      ) {
        return undefined;
      }
      const bounds = {
        ...(exclusiveMaximum !== undefined ? { exclusiveMaximum } : {}),
        ...(exclusiveMinimum !== undefined ? { exclusiveMinimum } : {}),
        ...(maximum !== undefined ? { maximum } : {}),
        ...(minimum !== undefined ? { minimum } : {}),
      };
      if (!isSatisfiableNumberRange(integer, bounds)) return undefined;
      return { spec: { ...bounds, integer, kind: "number" } };
    }
    default:
      return undefined;
  }
}

function fieldPrompt(
  id: string,
  property: Readonly<Record<string, unknown>>,
  fallbackMessage: string,
  visibleCount: number,
): string {
  const title = trimmedText(property.title);
  const description = trimmedText(property.description);
  const combined =
    title && description && title !== description
      ? `${title}\n${description}`
      : (title ??
        description ??
        (visibleCount === 1 ? trimmedText(fallbackMessage) : undefined) ??
        id);
  return boundText(combined, requestTextMaxLength);
}

/**
 * Applies a schema's `required` list to a form extracted by a flavor hook:
 * properties the schema leaves optional become skippable, and required properties
 * missing from answers cancel instead of sending an invalid accept.
 */
export function withOptionalChoices(
  form: AcpElicitationForm,
  requestedSchema: unknown,
): AcpElicitationForm {
  const schema = isRecord(requestedSchema) ? requestedSchema : undefined;
  const properties = isRecord(schema?.properties) ? schema.properties : {};
  const required = requiredIds(schema);
  return {
    ...(form.title !== undefined ? { title: form.title } : {}),
    fields: form.fields.map((field) =>
      field.required === undefined && Object.hasOwn(properties, field.id) && !required.has(field.id)
        ? { ...field, required: false }
        : field,
    ),
    respond: (answers) => {
      for (const field of form.fields) {
        if (!required.has(field.id)) continue;
        // Required multi-select with minItems === 0 explicitly allows empty/omitted.
        if (field.multiSelect && field.required === false) continue;
        const values = Object.hasOwn(answers, field.id) ? answers[field.id] : undefined;
        if (!values || values.length === 0) return { action: "cancel" };
      }
      return form.respond(answers);
    },
  };
}

/**
 * Compiles an ACP form elicitation JSON Schema into Opensteer `RequestFormField`s
 * paired with a typed `content`/`respond` builder. Returns undefined when the form
 * cannot be faithfully asked (caller should reply `{ action: "decline" }`).
 */
export function parseElicitationForm(
  requestedSchema: unknown,
  message: string,
  {
    allowOther = false,
    maxFields = maxFormFields,
  }: { readonly allowOther?: boolean; readonly maxFields?: number } = {},
): ParsedElicitationForm | undefined {
  const schema = isRecord(requestedSchema) ? requestedSchema : undefined;
  const rawProperties = isRecord(schema?.properties) ? schema.properties : undefined;
  if (!rawProperties) return undefined;
  const required = requiredIds(schema);
  const specs = new Map<string, ParsedFieldSpec>();
  const parsed: Array<{
    readonly choices?: FormChoice[];
    readonly id: string;
    readonly property: Readonly<Record<string, unknown>>;
  }> = [];

  for (const [id, raw] of Object.entries(rawProperties)) {
    if (!isValidFieldId(id) || !isRecord(raw)) return undefined;
    const field = parseField(raw);
    if (!field) return undefined;
    specs.set(id, field.spec);
    parsed.push({ ...(field.choices ? { choices: field.choices } : {}), id, property: raw });
  }

  // An optional `<id>__other` or `<id>_other` text property is the free-text companion
  // to an optional single-select `<id>`: fold them into one `custom: true` question and
  // route typed text to the companion on response.
  const companions = new Map<string, string>();
  for (const [id, spec] of specs) {
    if (spec.kind !== "choice" || required.has(id)) continue;
    const companionId = [`${id}__other`, `${id}_other`].find((candidate) => {
      const candidateSpec = specs.get(candidate);
      return candidateSpec?.kind === "text" && !candidateSpec.secret && !required.has(candidate);
    });
    if (companionId !== undefined) companions.set(id, companionId);
  }
  const folded = new Set(companions.values());
  const visible = parsed.filter(({ id }) => !folded.has(id));
  if (visible.length === 0 || visible.length > maxFields) return undefined;

  const fields: RequestFormField[] = visible.map(({ choices, id, property }) => {
    const spec = specs.get(id)!;
    const isRequired =
      spec.kind === "multiChoice" ? required.has(id) && spec.minItems > 0 : required.has(id);
    return {
      ...(choices && choices.length > 0 ? { choices } : {}),
      custom: spec.kind === "choice" && (companions.has(id) || allowOther),
      id,
      multiSelect: spec.kind === "multiChoice",
      prompt: fieldPrompt(id, property, message, visible.length),
      ...(isRequired ? {} : { required: false }),
      secret: spec.kind === "text" && spec.secret,
    };
  });

  const content = (
    answers: RequestFormAnswers,
  ): Record<string, AcpElicitationContentValue> | undefined => {
    const entries: Array<[string, AcpElicitationContentValue]> = [];
    for (const [id, spec] of specs) {
      if (folded.has(id)) continue;
      const hasEntry = Object.hasOwn(answers, id);
      const values = hasEntry ? answers[id]! : [];
      switch (spec.kind) {
        case "text": {
          if (values.length === 0) {
            if (required.has(id)) {
              if (spec.allowsEmpty) entries.push([id, ""]);
              else return undefined;
            }
            break;
          }
          if (values.length !== 1) return undefined;
          const value = values[0]!;
          if (value === "" && !spec.allowsEmpty) {
            if (required.has(id)) return undefined;
            break;
          }
          if (value.length < spec.minLength || value.length > spec.maxLength) return undefined;
          entries.push([id, value]);
          break;
        }
        case "boolean": {
          if (values.length === 0) {
            if (required.has(id)) return undefined;
            break;
          }
          if (values.length !== 1) return undefined;
          if (values[0] === "true") entries.push([id, true]);
          else if (values[0] === "false") entries.push([id, false]);
          else return undefined;
          break;
        }
        case "number": {
          if (values.length === 0) {
            if (required.has(id)) return undefined;
            break;
          }
          if (values.length !== 1) return undefined;
          const trimmed = values[0]!.trim();
          if (trimmed.length === 0) {
            if (required.has(id)) return undefined;
            break;
          }
          const parsedNumber = Number(trimmed);
          if (
            !Number.isFinite(parsedNumber) ||
            (spec.integer && !Number.isInteger(parsedNumber)) ||
            !matchesNumberBounds(parsedNumber, spec)
          ) {
            return undefined;
          }
          entries.push([id, parsedNumber]);
          break;
        }
        case "choice": {
          if (values.length === 0) {
            if (required.has(id)) return undefined;
            break;
          }
          if (values.length !== 1) return undefined;
          const rawValue = values[0]!;
          const mapped = spec.wireToSchema.get(rawValue);
          if (mapped !== undefined) {
            entries.push([id, mapped]);
            break;
          }
          if (allowOther && rawValue.trim().length > 0) {
            entries.push([id, rawValue]);
            break;
          }
          const companionId = companions.get(id);
          const companionSpec = companionId === undefined ? undefined : specs.get(companionId);
          if (companionId !== undefined && companionSpec?.kind === "text") {
            if (rawValue !== "" || companionSpec.allowsEmpty) {
              if (
                rawValue.length < companionSpec.minLength ||
                rawValue.length > companionSpec.maxLength
              ) {
                return undefined;
              }
              entries.push([companionId, rawValue]);
            }
            break;
          }
          return undefined;
        }
        case "multiChoice": {
          const selected: string[] = [];
          const seen = new Set<string>();
          for (const wireValue of values) {
            const mapped = spec.wireToSchema.get(wireValue);
            if (mapped === undefined) return undefined;
            if (!seen.has(mapped)) {
              seen.add(mapped);
              selected.push(mapped);
            }
          }
          if (selected.length === 0) {
            if (required.has(id)) {
              if (spec.minItems === 0) entries.push([id, []]);
              else return undefined;
            } else if (hasEntry && spec.minItems === 0) {
              entries.push([id, []]);
            }
            break;
          }
          if (selected.length < spec.minItems || selected.length > spec.maxItems) {
            return undefined;
          }
          entries.push([id, selected]);
          break;
        }
      }
    }
    return Object.fromEntries(entries);
  };

  return {
    content,
    fields,
    respond: (answers) => {
      const built = content(answers);
      return built === undefined ? { action: "cancel" } : { action: "accept", content: built };
    },
  };
}
