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

export function memoryStat(text: string) {
  const values = new Map(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const [key, value] = line.split(" ");
        return [key, Number(value)] as const;
      }),
  );
  const get = (key: string) => values.get(key) || 0;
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
  sample(text: string, available?: number) {
    if (available && Number.isSafeInteger(available)) {
      this.availableBefore ??= available;
      this.availableAfter = available;
    }
    if (!text) return;
    const stat = memoryStat(text);
    this.exit = stat;
    if (stat.anon > 0 && stat.workingBytes > (this.peak?.workingBytes ?? 0)) this.peak = stat;
  }
}
