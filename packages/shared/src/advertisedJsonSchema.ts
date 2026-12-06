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

function isNullSchema(value: unknown): boolean {
  return isJsonObject(value) && value.type === "null" && Object.keys(value).length === 1;
}

function isObjectSchema(value: unknown): value is JsonObject & { properties: JsonObject } {
  return isJsonObject(value) && value.type === "object" && isJsonObject(value.properties);
}

function unionBranches(value: unknown): unknown[] | undefined {
  if (!isJsonObject(value)) return undefined;
  const key = Array.isArray(value.oneOf) ? "oneOf" : Array.isArray(value.anyOf) ? "anyOf" : null;
  if (!key) return undefined;
  const keys = Object.keys(value);
  return keys.length === 1 ? (value[key] as unknown[]) : undefined;
}

function stringEnumValues(value: unknown): {
  readonly values: readonly string[];
  readonly description?: string;
} | null {
  if (!isJsonObject(value) || !Array.isArray(value.enum) || value.enum.length === 0) return null;
  if (!value.enum.every((item): item is string => typeof item === "string")) return null;
  for (const key of Object.keys(value)) {
    if (key !== "enum" && key !== "type" && key !== "description") return null;
  }
  if (value.type !== undefined && value.type !== "string") return null;
  return {
    values: value.enum,
    ...(typeof value.description === "string" ? { description: value.description } : {}),
  };
}

function withoutDescription(value: unknown): string {
  if (!isJsonObject(value) || !("description" in value)) return JSON.stringify(value);
  const { description: _description, ...rest } = value;
  return JSON.stringify(rest);
}

function deduplicateBranches(branches: readonly unknown[]): unknown[] {
  const deduped: unknown[] = [];
  const keys = new Map<string, number>();
  for (const branch of branches) {
    const key = withoutDescription(branch);
    const existingIndex = keys.get(key);
    if (existingIndex === undefined) {
      keys.set(key, deduped.length);
      deduped.push(branch);
      continue;
    }
    const existing = deduped[existingIndex];
    if (
      isJsonObject(existing) &&
      isJsonObject(branch) &&
      typeof branch.description === "string" &&
      (typeof existing.description !== "string" ||
        branch.description.length > existing.description.length)
    ) {
      deduped[existingIndex] = branch;
    }
  }
  return deduped;
}

function mergePropertyOptions(options: readonly unknown[]): unknown {
  const deduped = deduplicateBranches(options);
  if (deduped.length === 1) return deduped[0];
  const enums = deduped.map(stringEnumValues);
  if (enums.every((entry): entry is NonNullable<typeof entry> => entry !== null)) {
    const values = [...new Set(enums.flatMap((entry) => entry.values))];
    const description = enums
      .map((entry) => entry.description)
      .filter((entry): entry is string => typeof entry === "string")
      .sort((a, b) => b.length - a.length)[0];
    return {
      type: "string",
      enum: values,
      ...(description ? { description } : {}),
    };
  }
  return normalizeUnion({ anyOf: deduped }, false, false);
}

function mergeObjectSchemas(
  variants: readonly (JsonObject & { properties: JsonObject })[],
): JsonObject {
  const options = new Map<string, unknown[]>();
  for (const variant of variants) {
    for (const [name, property] of Object.entries(variant.properties)) {
      const seen = options.get(name) ?? [];
      seen.push(property);
      options.set(name, seen);
    }
  }
  const requiredBy = (variant: JsonObject) =>
    new Set(Array.isArray(variant.required) ? (variant.required as string[]) : []);
  const required = [...requiredBy(variants[0] ?? {})].filter((name) =>
    variants.every((variant) => requiredBy(variant).has(name)),
  );
  return {
    type: "object",
    ...(variants.every(({ additionalProperties }) => additionalProperties === false)
      ? { additionalProperties: false }
      : {}),
    properties: Object.fromEntries(
      [...options].map(([name, list]) => [name, mergePropertyOptions(list)]),
    ),
    ...(required.length ? { required } : {}),
  };
}

function normalizeUnion(schema: JsonObject, optional: boolean, isRoot: boolean): JsonObject {
  const key = "oneOf" in schema ? "oneOf" : "anyOf" in schema ? "anyOf" : undefined;
  if (!key) return schema;
  const { [key]: rawVariants, ...rest } = schema;
  if (!Array.isArray(rawVariants)) return schema;
  if (isRoot) {
    if ("properties" in rest || !rawVariants.every(isObjectSchema)) {
      throw new Error("A tool input root union must hold only object schemas");
    }
  }
  const flatten = (items: readonly unknown[]): unknown[] =>
    items.flatMap((item) => {
      const nested = unionBranches(item);
      return nested ? flatten(nested) : [item];
    });
  let branches = flatten(rawVariants);
  if (optional) {
    const nonNull = branches.filter((branch) => !isNullSchema(branch));
    if (nonNull.length > 0) branches = nonNull;
  }
  branches = deduplicateBranches(branches);
  if (branches.length === 1) {
    const only = branches[0];
    if (isJsonObject(only)) {
      return { ...only, ...rest };
    }
    return { ...rest, anyOf: branches };
  }
  const objectBranches = branches.filter(isObjectSchema);
  if (objectBranches.length >= 2) {
    const merged = mergeObjectSchemas(objectBranches);
    const otherBranches = branches.filter((branch) => !isObjectSchema(branch));
    if (otherBranches.length === 0) {
      return { ...rest, ...merged };
    }
    return { ...rest, anyOf: [merged, ...otherBranches] };
  }
  return { ...rest, anyOf: branches };
}

function compactSchema(value: unknown, optional: boolean, isRoot: boolean): unknown {
  if (!isJsonObject(value)) return value;
  if (isRoot && "allOf" in value) {
    throw new Error("A tool input root cannot be advertised with allOf");
  }
  const required = new Set(Array.isArray(value.required) ? (value.required as string[]) : []);
  const entries: [string, unknown][] = [];
  for (const [key, child] of Object.entries(value)) {
    if (key === "$schema" || key === "pattern") continue;
    if (key === "additionalProperties" && child === true) continue;
    if (safeIntegerBounds[key] === child) continue;
    // Gemini rejects function declarations with non-string enums or consts.
    if (key === "const") {
      if (typeof child === "string") entries.push(["enum", [child]]);
      continue;
    }
    if (key === "enum" && Array.isArray(child) && child.some((item) => typeof item !== "string")) {
      continue;
    }
    if (schemaMaps.has(key) && isJsonObject(child)) {
      entries.push([
        key,
        Object.fromEntries(
          Object.entries(child).map(([name, schema]) => [
            name,
            compactSchema(schema, key === "properties" && !required.has(name), false),
          ]),
        ),
      ]);
      continue;
    }
    if (schemaArrays.has(key) && Array.isArray(child)) {
      entries.push([key, child.map((item) => compactSchema(item, false, false))]);
      continue;
    }
    if (schemaValues.has(key)) {
      entries.push([
        key,
        Array.isArray(child)
          ? child.map((item) => compactSchema(item, false, false))
          : compactSchema(child, false, false),
      ]);
      continue;
    }
    entries.push([key, child]);
  }
  return normalizeUnion(Object.fromEntries(entries), optional, isRoot);
}

/**
 * Model-facing schema only; callers validate with the original full schema.
 * Strips noise (`$schema`, `pattern`, `additionalProperties: true`, JS safe-integer bounds),
 * normalizes string `const` to `enum` and drops non-string `const`/`enum` (which Gemini rejects),
 * deduplicates union branches, drops optional `null` branches, and merges object unions into one
 * flat object at every depth so engines such as Claude Code and Antigravity never drop tools.
 */
export function advertisedJsonSchema<T extends Record<string, unknown>>(schema: T): T {
  return compactSchema(schema, false, true) as T;
}
