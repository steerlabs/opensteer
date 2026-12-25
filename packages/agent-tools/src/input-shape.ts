import { isRecord } from "@opensteer/shared/isRecord";

/** Long enough for every tool's own fields; a refusal is no place for a whole schema. */
const longestShape = 900;

/** Whether arguments had the wrong shape, not only a value out of bounds. */
export function wrongShape(issues: readonly { readonly code?: string | undefined }[]): boolean {
  return issues.some(({ code }) =>
    ["invalid_type", "invalid_union", "invalid_value", "unrecognized_keys"].includes(code ?? ""),
  );
}

/**
 * An advertised input schema in one line, `{ tabIds: string[], reason?: string }`, for a caller
 * whose arguments did not fit it. Where an input has variants, only those the given value can
 * still become are named.
 */
export function inputShape(schema: unknown, given: unknown): string {
  const definitions = isRecord(schema) && isRecord(schema.$defs) ? schema.$defs : {};
  const resolve = (node: unknown): unknown =>
    isRecord(node) && typeof node.$ref === "string"
      ? definitions[node.$ref.replace("#/$defs/", "")]
      : node;
  const propertiesOf = (node: unknown): Record<string, unknown> => {
    const resolved = resolve(node);
    return isRecord(resolved) && isRecord(resolved.properties) ? resolved.properties : {};
  };
  /** The one value a property can have, such as the `kind` of a variant. */
  const constantOf = (node: unknown): unknown => {
    const at = resolve(node);
    if (!isRecord(at)) return undefined;
    return "const" in at
      ? at.const
      : Array.isArray(at.enum) && at.enum.length === 1
        ? at.enum[0]
        : undefined;
  };
  const fits = (variant: unknown, value: unknown) =>
    !isRecord(value) ||
    Object.entries(propertiesOf(variant)).every(([name, property]) => {
      const constant = constantOf(property);
      return constant === undefined || value[name] === undefined || value[name] === constant;
    });
  const show = (node: unknown, value: unknown, depth: number): string => {
    const at = resolve(node);
    if (!isRecord(at)) return "unknown";
    if ("const" in at) return JSON.stringify(at.const);
    if (Array.isArray(at.enum)) return at.enum.map((item) => JSON.stringify(item)).join(" | ");
    const variants = Array.isArray(at.anyOf) ? at.anyOf : Array.isArray(at.oneOf) ? at.oneOf : null;
    if (variants) {
      const meant = variants.filter((variant) => fits(variant, value));
      return [
        ...new Set((meant.length ? meant : variants).map((item) => show(item, value, depth))),
      ].join(" | ");
    }
    if (at.type === "array") {
      const item = show(at.items, undefined, depth);
      return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
    }
    if (at.type === "object") {
      const entries = Object.entries(propertiesOf(at));
      if (!entries.length || depth > 3) return "object";
      const required = Array.isArray(at.required) ? at.required : [];
      const inner = isRecord(value) ? value : {};
      return `{ ${entries
        .map(
          ([name, property]) =>
            `${name}${required.includes(name) ? "" : "?"}: ${show(property, inner[name], depth + 1)}`,
        )
        .join(", ")} }`;
    }
    return at.type === "integer" ? "number" : typeof at.type === "string" ? at.type : "unknown";
  };
  const shape = show(schema, given, 0);
  return shape.length > longestShape ? `${shape.slice(0, longestShape)}…` : shape;
}
