const schemaMaps = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
const schemaArrays = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaValues = new Set([
  "items",
  "additionalItems",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

const safeIntegerBounds: Readonly<Record<string, number>> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isObjectSchema(value: unknown): value is JsonObject & { properties: JsonObject } {
  return isJsonObject(value) && value.type === "object" && isJsonObject(value.properties);
}

function bareUnionBranches(value: unknown): unknown[] | undefined {
  if (!isJsonObject(value)) return undefined;
  const key = Array.isArray(value.oneOf) ? "oneOf" : Array.isArray(value.anyOf) ? "anyOf" : null;
  if (!key) return undefined;
  return Object.keys(value).length === 1 ? (value[key] as unknown[]) : undefined;
}

function deduplicateBranches(branches: readonly unknown[]): unknown[] {
  const deduped: unknown[] = [];
  const seen = new Set<string>();
  for (const branch of branches) {
    const key = JSON.stringify(branch);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(branch);
  }
  return deduped;
}

function normalizeUnion(schema: JsonObject): JsonObject {
  const key = "oneOf" in schema ? "oneOf" : "anyOf" in schema ? "anyOf" : undefined;
  if (!key) return schema;
  const { [key]: rawVariants, ...rest } = schema;
  if (!Array.isArray(rawVariants)) return schema;
  const flatten = (items: readonly unknown[]): unknown[] =>
    items.flatMap((item) => {
      const nested = bareUnionBranches(item);
      return nested ? flatten(nested) : [item];
    });
  const branches = deduplicateBranches(flatten(rawVariants));
  if (branches.length === 1 && isJsonObject(branches[0]) && !("properties" in rest)) {
    return { ...branches[0], ...rest };
  }
  return { ...rest, anyOf: branches };
}

function compactSchema(value: unknown): unknown {
  if (!isJsonObject(value)) return value;
  const entries: [string, unknown][] = [];
  for (const [key, child] of Object.entries(value)) {
    if (key === "$schema" || key === "pattern") continue;
    if (key === "additionalProperties" && child === true) continue;
    if (safeIntegerBounds[key] === child) continue;
    if (key === "const" && typeof child === "string") {
      entries.push(["enum", [child]]);
      continue;
    }
    // Gemini rejects function declarations whose enum contains non-string values.
    if (key === "enum" && Array.isArray(child)) {
      const strings = child.filter((item): item is string => typeof item === "string");
      if (strings.length === child.length) {
        entries.push([key, child]);
      } else if (strings.length > 0) {
        entries.push([key, strings]);
      }
      continue;
    }
    if (schemaMaps.has(key) && isJsonObject(child)) {
      entries.push([
        key,
        Object.fromEntries(
          Object.entries(child).map(([name, schema]) => [name, compactSchema(schema)]),
        ),
      ]);
      continue;
    }
    if (schemaArrays.has(key) && Array.isArray(child)) {
      entries.push([key, child.map((item) => compactSchema(item))]);
      continue;
    }
    if (schemaValues.has(key)) {
      entries.push([
        key,
        Array.isArray(child) ? child.map((item) => compactSchema(item)) : compactSchema(child),
      ]);
      continue;
    }
    entries.push([key, child]);
  }
  return normalizeUnion(Object.fromEntries(entries));
}

function objectRoot(schema: JsonObject): JsonObject {
  if ("allOf" in schema) throw new Error("A tool input root cannot be advertised with allOf");
  const key = "oneOf" in schema ? "oneOf" : "anyOf" in schema ? "anyOf" : undefined;
  if (!key) return schema;
  const { [key]: variants, ...root } = schema;
  if ("properties" in root || !Array.isArray(variants) || !variants.every(isObjectSchema)) {
    throw new Error("A tool input root union must hold only object schemas");
  }
  const options = new Map<string, unknown[]>();
  for (const variant of variants) {
    for (const [name, property] of Object.entries(variant.properties)) {
      const seen = options.get(name) ?? [];
      if (!seen.some((option) => JSON.stringify(option) === JSON.stringify(property))) {
        seen.push(property);
      }
      options.set(name, seen);
    }
  }
  const requiredBy = (variant: JsonObject) =>
    new Set(Array.isArray(variant.required) ? (variant.required as string[]) : []);
  const required = [...requiredBy(variants[0] ?? {})].filter((name) =>
    variants.every((variant) => requiredBy(variant).has(name)),
  );
  return {
    ...root,
    type: "object",
    ...(variants.every(({ additionalProperties }) => additionalProperties === false)
      ? { additionalProperties: false }
      : {}),
    properties: Object.fromEntries(
      [...options].map(([name, [only, ...rest]]) => [
        name,
        rest.length ? { anyOf: [only, ...rest] } : only,
      ]),
    ),
    ...(required.length ? { required } : {}),
  };
}

/**
 * Model-facing schema only; callers validate with the original full schema.
 * Losslessly strips noise (`$schema`, `pattern`, `additionalProperties: true`, JS safe-integer
 * bounds), deduplicates identical union branches (e.g. `DeviceIdSchema` after `pattern` stripping),
 * normalizes `oneOf` to `anyOf` and string `const` to `enum`, and drops non-string `enum` values.
 * Keeps nullable branches and nested discriminated unions intact so every engine sees exact
 * per-variant requirements; merges only root object unions (required by Anthropic).
 */
export function advertisedJsonSchema<T extends Record<string, unknown>>(schema: T): T {
  return objectRoot(compactSchema(schema) as JsonObject) as T;
}
