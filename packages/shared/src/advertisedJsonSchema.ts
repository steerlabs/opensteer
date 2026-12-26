/** Keywords whose value maps names to subschemas (the names are data, never keywords). */
export const schemaMapKeywords: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
]);
/** Keywords whose value is a list of subschemas. */
export const schemaArrayKeywords: ReadonlySet<string> = new Set([
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems",
]);
/** Keywords whose value is one subschema (or, for legacy tuple `items`, a list of them). */
export const schemaValueKeywords: ReadonlySet<string> = new Set([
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

// `$defs`/`definitions` apply only through `$ref`, which is inlined or collapsed below.
const droppedKeywords = new Set(["$schema", "pattern", "$defs", "definitions", "propertyNames"]);
const advertisedFormats = new Set(["date-time"]);

const annotationKeywords = new Set(["description", "default", "title"]);
const maxRefExpansions = 256;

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

/** The subschemas a schema node applies in place, by keyword position (definitions excluded). */
export function subschemasOf(schema: Readonly<JsonObject>): unknown[] {
  const found: unknown[] = [];
  for (const [key, child] of Object.entries(schema)) {
    if (schemaMapKeywords.has(key) && isJsonObject(child)) found.push(...Object.values(child));
    else if (schemaArrayKeywords.has(key) && Array.isArray(child)) found.push(...child);
    else if (schemaValueKeywords.has(key)) found.push(...(Array.isArray(child) ? child : [child]));
  }
  return found;
}

/** Local `$ref` targets of one document, and whether expanding each would never end. */
class LocalRefs {
  readonly #root: JsonObject;
  /** Keep `const` and `enum` values that are not strings. */
  readonly allLiterals: boolean;
  readonly #recursive = new Map<JsonObject, boolean>();
  #expansions = 0;

  constructor(root: JsonObject, allLiterals: boolean) {
    this.#root = root;
    this.allLiterals = allLiterals;
  }

  /** Resolves `#` or an RFC 6901 URI-fragment pointer (`#/a~1b/c%20d`); anything else is unresolved. */
  target(ref: unknown): JsonObject | boolean | undefined {
    if (ref !== "#" && !(typeof ref === "string" && ref.startsWith("#/"))) return undefined;
    let node: unknown = this.#root;
    for (const token of ref === "#" ? [] : ref.slice(2).split("/")) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(token);
      } catch {
        return undefined;
      }
      const name = decoded.replaceAll("~1", "/").replaceAll("~0", "~");
      if (Array.isArray(node)) {
        node = /^(?:0|[1-9]\d*)$/u.test(name) ? node[Number(name)] : undefined;
      } else if (isJsonObject(node) && Object.hasOwn(node, name)) {
        node = node[name];
      } else {
        return undefined;
      }
    }
    return isJsonObject(node) || typeof node === "boolean" ? node : undefined;
  }

  consumeExpansion(): boolean {
    if (this.#expansions >= maxRefExpansions) return false;
    this.#expansions++;
    return true;
  }

  /** True when `target` reaches itself through `$ref`s, so it cannot be inlined finitely. */
  isRecursive(target: JsonObject): boolean {
    let recursive = this.#recursive.get(target);
    if (recursive === undefined) {
      recursive = this.#reaches(target);
      this.#recursive.set(target, recursive);
    }
    return recursive;
  }

  #reaches(goal: JsonObject): boolean {
    const seen = new Set<JsonObject>();
    const pending = this.#next(goal);
    while (pending.length) {
      const node = pending.pop();
      if (!isJsonObject(node) || seen.has(node)) continue;
      if (node === goal) return true;
      seen.add(node);
      pending.push(...this.#next(node));
    }
    return false;
  }

  #next(node: JsonObject): unknown[] {
    const target = "$ref" in node ? this.target(node.$ref) : undefined;
    return isJsonObject(target) ? [...subschemasOf(node), target] : subschemasOf(node);
  }
}

/** True when merging `overlay` onto `base` cannot clobber or contradict structural constraints. */
function isCompatibleMerge(base: JsonObject, overlay: JsonObject): boolean {
  const overlayKeys = Object.keys(overlay);
  if (overlayKeys.length === 0 || Object.keys(base).length === 0) return true;
  const baseRestrictsObject =
    "properties" in base || "required" in base || base.additionalProperties === false;
  const overlayRestrictsObject =
    "properties" in overlay || "required" in overlay || overlay.additionalProperties === false;
  if (baseRestrictsObject && overlayRestrictsObject) return false;
  return overlayKeys.every((key) => annotationKeywords.has(key) || !(key in base));
}

/**
 * Replaces a `$ref` with its target merged under compatible sibling keywords. A recursive,
 * external, unresolvable, or budget-exceeded target collapses to the siblings alone (`{}` when
 * there are none). A boolean `false` target stays `false` so enclosing unions can drop the branch.
 */
function inlineRef(schema: JsonObject, refs: LocalRefs): JsonObject | false {
  let current: JsonObject = schema;
  while ("$ref" in current) {
    const { $ref: ref, ...siblings } = current;
    const target = refs.target(ref);
    if (target === false) return false;
    if (target === true) {
      current = siblings;
      continue;
    }
    current =
      target &&
      !refs.isRecursive(target) &&
      isCompatibleMerge(target, siblings) &&
      refs.consumeExpansion()
        ? { ...target, ...siblings }
        : siblings;
  }
  return current;
}

function inclusiveIntegerBound(bound: unknown, step: 1 | -1): number | undefined {
  if (typeof bound !== "number") return undefined;
  const inclusive = bound + step;
  return Number.isSafeInteger(bound) && Number.isSafeInteger(inclusive) ? inclusive : undefined;
}

/** Integer exclusive bounds become inclusive ones; any other exclusive bound is dropped. */
function inclusiveBounds(schema: JsonObject): JsonObject {
  if (!("exclusiveMinimum" in schema) && !("exclusiveMaximum" in schema)) return schema;
  const { exclusiveMinimum, exclusiveMaximum, ...rest } = schema;
  if (rest.type !== "integer") return rest;
  const minimum = inclusiveIntegerBound(exclusiveMinimum, 1);
  if (minimum !== undefined) {
    rest.minimum = typeof rest.minimum === "number" ? Math.max(rest.minimum, minimum) : minimum;
  }
  const maximum = inclusiveIntegerBound(exclusiveMaximum, -1);
  if (maximum !== undefined) {
    rest.maximum = typeof rest.maximum === "number" ? Math.min(rest.maximum, maximum) : maximum;
  }
  return rest;
}

function isEmptySchema(value: unknown): boolean {
  return value === true || (isJsonObject(value) && Object.keys(value).length === 0);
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

function normalizeUnion(schema: JsonObject, atRoot: boolean): JsonObject {
  const key = "oneOf" in schema ? "oneOf" : "anyOf" in schema ? "anyOf" : undefined;
  if (!key) return schema;
  const { [key]: rawVariants, ...rest } = schema;
  if (!Array.isArray(rawVariants)) return schema;
  const flatten = (items: readonly unknown[]): unknown[] =>
    items.flatMap((item) => {
      const nested = bareUnionBranches(item);
      return nested ? flatten(nested) : [item];
    });
  const branches = deduplicateBranches(flatten(rawVariants)).filter((branch) => branch !== false);
  if (branches.length === 0) return rest;
  // An unconstrained branch (e.g. a collapsed recursive `$ref`) admits everything; keep root
  // unions intact so `objectRoot` still enforces that a tool input root is an object.
  if (!atRoot && branches.some(isEmptySchema)) return rest;
  if (branches.length === 1 && isJsonObject(branches[0]) && !("properties" in rest)) {
    return { ...branches[0], ...rest };
  }
  return { ...rest, anyOf: branches };
}

/** `{ description, allOf: [only] }` (Zod's draft-7 wrapper for a described `$ref`) becomes one node. */
function flattenSingleAllOf(schema: JsonObject): JsonObject {
  const { allOf, ...rest } = schema;
  if (!Array.isArray(allOf) || allOf.length !== 1) return schema;
  const [only] = allOf;
  if (only === true) return rest;
  if (!isJsonObject(only) || !isCompatibleMerge(only, rest)) return schema;
  return { ...only, ...rest };
}

function compactSchema(
  value: unknown,
  refs: LocalRefs,
  atRoot = false,
  allowFalse = false,
): unknown {
  if (!isJsonObject(value)) return value;
  const resolved = inlineRef(value, refs);
  if (resolved === false) return allowFalse ? false : {};
  const schema = inclusiveBounds(resolved);
  const entries: [string, unknown][] = [];
  for (const [key, child] of Object.entries(schema)) {
    if (droppedKeywords.has(key)) continue;
    if (safeIntegerBounds[key] === child) continue;
    if (key === "format") {
      if (typeof child === "string" && advertisedFormats.has(child)) entries.push([key, child]);
      continue;
    }
    if (key === "const") {
      if (typeof child === "string" || refs.allLiterals) entries.push(["enum", [child]]);
      continue;
    }
    // Gemini rejects function declarations whose enum contains non-string values.
    if (key === "enum" && Array.isArray(child) && !refs.allLiterals) {
      const strings = child.filter((item): item is string => typeof item === "string");
      if (strings.length === child.length) {
        entries.push([key, child]);
      } else if (strings.length > 0) {
        entries.push([key, strings]);
      }
      continue;
    }
    if (key === "additionalProperties") {
      const compacted = compactSchema(child, refs, false, true);
      if (!isEmptySchema(compacted)) entries.push([key, compacted]);
      continue;
    }
    if (schemaMapKeywords.has(key) && isJsonObject(child)) {
      entries.push([
        key,
        Object.fromEntries(
          Object.entries(child).map(([name, schema]) => [name, compactSchema(schema, refs)]),
        ),
      ]);
      continue;
    }
    if (schemaArrayKeywords.has(key) && Array.isArray(child)) {
      const allowBranchFalse = key === "anyOf" || key === "oneOf";
      entries.push([key, child.map((item) => compactSchema(item, refs, false, allowBranchFalse))]);
      continue;
    }
    if (schemaValueKeywords.has(key)) {
      entries.push([
        key,
        Array.isArray(child)
          ? child.map((item) => compactSchema(item, refs))
          : compactSchema(child, refs),
      ]);
      continue;
    }
    entries.push([key, child]);
  }
  const compacted = Object.fromEntries(entries);
  return normalizeUnion(atRoot ? compacted : flattenSingleAllOf(compacted), atRoot);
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
 * Model-facing schema only; callers validate with the original full schema, which never changes.
 * Strips noise (`$schema`, `pattern`, open `additionalProperties`, JS safe-integer bounds),
 * deduplicates identical union branches (e.g. `DeviceIdSchema` after `pattern` stripping), and
 * normalizes `oneOf` to `anyOf`, string `const` to `enum`, and integer exclusive bounds to
 * inclusive ones. Inlines non-recursive local `$ref`s and drops `$defs`/`definitions`.
 *
 * Deliberately looser than the source, so strict provider validators (Gemini, OpenAI-compatible
 * gateways that reject recursive schemas) accept every tool: a `$ref` to a recursive target such
 * as Zod's `z.json()` collapses to its sibling keywords (`{}` when bare); `propertyNames`,
 * non-string `const`/`enum` values, non-integer exclusive bounds, and every `format` except
 * `date-time` are dropped. Keeps nullable branches and nested discriminated unions intact so every
 * engine sees exact per-variant requirements; merges only root object unions (Anthropic requires
 * an object root) and flattens single-entry `allOf` everywhere but the root.
 *
 * `allLiterals` is for a schema no gateway gets, only shown: it keeps non-string `const`/`enum`.
 */
export function advertisedJsonSchema<T extends Record<string, unknown>>(
  schema: T,
  { allLiterals = false } = {},
): T {
  const refs = new LocalRefs(schema, allLiterals);
  return objectRoot(compactSchema(schema, refs, true) as JsonObject) as T;
}
