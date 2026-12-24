/**
 * Every value like this one with a single value in it changed, left out, or put in a list, from
 * `pool`. What does not parse any more is the caller's to drop.
 */
export function changedValues(value: unknown, pool: readonly unknown[]): unknown[] {
  if (Array.isArray(value))
    return [
      ...pool.map((one) => [...value, one]),
      ...value.flatMap((item, index) => [
        value.filter((_, at) => at !== index),
        ...changedValues(item, pool).map((next) =>
          value.map((old, at) => (at === index ? next : old)),
        ),
      ]),
    ];
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([key, item]) => [
      Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)),
      ...changedValues(item, pool).map((next) => ({ ...value, [key]: next })),
    ]);
  return [...pool, typeof value === "string" ? `${value}x` : !value].filter((one) => one !== value);
}
