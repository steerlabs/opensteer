// memory.peak also charges clean executable pages and the NFS page cache.
// Sample the non-reclaimable part instead. Keep both for comparison in logs.
export const memoryStatKeys = [
  "anon",
  "shmem",
  "kernel",
  "slab_reclaimable",
  "slab_unreclaimable",
  "kernel_stack",
  "pagetables",
  "file",
  "inactive_file",
] as const;

export function memoryStat(input: string | Readonly<Record<string, number>>) {
  let get: (key: string) => number;
  if (typeof input === "string") {
    const values = new Map<string, number>();
    for (const line of input.trim().split("\n")) {
      const separator = line.indexOf(" ");
      if (separator <= 0) continue;
      values.set(line.slice(0, separator), Number(line.slice(separator + 1)));
    }
    get = (key) => values.get(key) || 0;
  } else {
    get = (key) => Number(input[key]) || 0;
  }
  const anon = get("anon");
  const kernel = get("kernel");
  const slab = get("slab_unreclaimable");
  const fixed = kernel
    ? Math.max(0, kernel - get("slab_reclaimable"))
    : slab + get("kernel_stack") + get("pagetables");
  return {
    anon,
    kernel,
    file: get("file"),
    inactive_file: get("inactive_file"),
    slab_unreclaimable: slab,
    workingBytes: anon + get("shmem") + fixed,
  };
}

export class GroupMemory {
  shared = false;
  peak?: ReturnType<typeof memoryStat>;
  exit?: ReturnType<typeof memoryStat>;
  availableBefore?: number;
  availableAfter?: number;
  sample(input: string | Readonly<Record<string, number>>, available?: number) {
    if (available && Number.isSafeInteger(available)) {
      this.availableBefore ??= available;
      this.availableAfter = available;
    }
    if (typeof input === "string" && !input) return;
    const stat = memoryStat(input);
    this.exit = stat;
    if (stat.anon > 0 && stat.workingBytes > (this.peak?.workingBytes ?? 0)) this.peak = stat;
  }
}
