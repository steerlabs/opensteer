import { isRecord } from "@opensteer/shared/isRecord";

/**
 * The same JSON value as PostgreSQL can store it. jsonb refuses half of a
 * surrogate pair and U+0000 in any text, keys included: the one is made
 * well-formed and the other becomes U+FFFD, as in tool output.
 */
export function storableJson<Value>(value: Value): Value {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "string") return storableText(item);
      if (!isRecord(item)) return item;
      return Object.fromEntries(
        Object.entries(item).map(([key, entry]) => [storableText(key), entry]),
      );
    }),
  ) as Value;
}
export function storableText(text: string): string {
  return text.toWellFormed().replaceAll("\u0000", "\uFFFD");
}

/**
 * `JSON.stringify` for a jsonb parameter. It writes both as escapes, so the finished text can be
 * put right in one pass: a cut that split an emoji must not take a whole transaction back.
 */
export function storableJsonText(value: unknown): string {
  const text = JSON.stringify(value);
  if (!/\\u(?:0000|d[89a-f])/u.test(text)) return text;
  // Escapes are read whole from the left, so a written-out "\\ud83d" is not taken for one.
  return text.replace(/\\(?:u0000|ud[89a-f][0-9a-f]{2}|.)/gu, (escape) =>
    escape.length > 2 ? "\\ufffd" : escape,
  );
}
