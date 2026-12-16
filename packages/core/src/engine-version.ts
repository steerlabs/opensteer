/** Dotted CLI versions used by the Runner and the account settings UI. */
export function compareEngineVersions(left: string, right: string): number {
  const parts = (value: string) =>
    value
      .split("-")[0]
      ?.split(".")
      .map((part) => Number.parseInt(part, 10)) ?? [];
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference < 0 ? -1 : 1;
  }
  return 0;
}

export function compareEngineRevisions(left: string, right: string): number {
  const revision = /^(.*?)-R(\d+(?:\.\d+)*)$/;
  const a = revision.exec(left);
  const b = revision.exec(right);
  if (!a?.[1] || !b?.[1]) return compareEngineVersions(left, right);
  const base = compareEngineVersions(a[1], b[1]);
  if (base !== 0) return base;
  return compareEngineVersions(a[2] ?? "0", b[2] ?? "0");
}
