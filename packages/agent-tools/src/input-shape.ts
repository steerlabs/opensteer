import { isRecord } from "@opensteer/shared/isRecord";

/** Enough for nearly every tool. A refusal is no place for a longer one, and half of it misleads. */
const longestShape = 900;

/**
 * What a refused call was expected to give, in one line such as
 * `{ tabIds: string[], reason?: string }`. Where an input has variants, only those the given value
 * can still become are named. Undefined when the given value has that shape already, so that the
 * line would only repeat what was refused, and when the line would be too long.
 */
export function inputShape(schema: unknown, given: unknown): string | undefined {
  if (hasShape(schema, given)) return undefined;
  const shape = show(schema, given);
  return shape.length > longestShape ? undefined : shape;
}

const propertiesOf = (node: Record<string, unknown>) =>
  isRecord(node.properties) ? node.properties : {};
const requiredOf = (node: Record<string, unknown>): readonly string[] =>
  Array.isArray(node.required) ? node.required : [];

/** Whether `show` would describe this value: bounds and formats are not part of a shape. */
function hasShape(node: unknown, value: unknown): boolean {
  if (!isRecord(node)) return true;
  if (Array.isArray(node.enum)) return node.enum.includes(value);
  if (Array.isArray(node.anyOf)) return node.anyOf.some((variant) => hasShape(variant, value));
  switch (node.type) {
    case "array":
      return Array.isArray(value) && value.every((item) => hasShape(node.items, item));
    case "object": {
      const properties = propertiesOf(node);
      return (
        isRecord(value) &&
        requiredOf(node).every((name) => Object.hasOwn(value, name)) &&
        Object.entries(value).every(([name, inner]) =>
          Object.hasOwn(properties, name)
            ? hasShape(properties[name], inner)
            : node.additionalProperties !== false && hasShape(node.additionalProperties, inner),
        )
      );
    }
    case "integer":
      return Number.isInteger(value);
    case "null":
      return value === null;
    case "string":
    case "number":
    case "boolean":
      return typeof value === node.type;
    default:
      return true;
  }
}

/** Whether no value given so far, such as the `kind`, rules this variant out. */
const canBecome = (variant: unknown, value: unknown) =>
  !isRecord(variant) ||
  !isRecord(value) ||
  Object.entries(propertiesOf(variant)).every(
    ([name, property]) =>
      !isRecord(property) ||
      !Array.isArray(property.enum) ||
      !Object.hasOwn(value, name) ||
      hasShape(property, value[name]),
  );

function show(node: unknown, value: unknown): string {
  if (!isRecord(node)) return "unknown";
  if (Array.isArray(node.enum)) return node.enum.map((item) => JSON.stringify(item)).join(" | ");
  if (Array.isArray(node.anyOf)) {
    const meant = node.anyOf.filter((variant) => canBecome(variant, value));
    const shown = (meant.length ? meant : node.anyOf).map((variant) => show(variant, value));
    return [...new Set(shown)].join(" | ");
  }
  if (node.type === "array") {
    const item = show(node.items, undefined);
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  if (node.type === "object") {
    const given = isRecord(value) ? value : {};
    const fields = Object.entries(propertiesOf(node)).map(
      ([name, property]) =>
        `${name}${requiredOf(node).includes(name) ? "" : "?"}: ${show(property, given[name])}`,
    );
    if (isRecord(node.additionalProperties))
      fields.push(`[name: string]: ${show(node.additionalProperties, undefined)}`);
    if (fields.length) return `{ ${fields.join(", ")} }`;
    return node.additionalProperties === false ? "{}" : "object";
  }
  return typeof node.type === "string" ? node.type : "unknown";
}
