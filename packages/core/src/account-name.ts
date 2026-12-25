export function nextAccountName(name: string, takenNames: readonly string[]): string {
  const taken = new Set(takenNames);
  if (!taken.has(name)) return name;
  for (let index = 2; ; index += 1) {
    const candidate = `${name} ${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}
