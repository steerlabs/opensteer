import type { PrivateFilesystem } from "@opensteer/client/connections";
import { TaskGroupIdSchema, taskGroupLimit } from "@opensteer/core";
import { z } from "zod";

// Group ids belong to one person. Keep only ids, never names or task details.
const kept = taskGroupLimit * 16;
const file = z.object({
  schemaVersion: z.literal(1),
  collapsed: z.array(TaskGroupIdSchema).max(kept),
});

export function createCollapsedTaskGroups(files: PrivateFilesystem, path: string) {
  let snapshot: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const publish = (next: ReadonlySet<string>) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  // A tap before the read finishes wins over what the file says.
  const early = new Map<string, boolean>();
  let loaded = false;
  let writes = Promise.resolve();
  const save = () => {
    const value = JSON.stringify({ schemaVersion: 1, collapsed: [...snapshot] });
    writes = writes.then(() => files.writeFileAtomic(path, value)).catch(() => undefined);
  };
  void files
    .readFile(path, 256 * 1024)
    .then((bytes) => {
      if (bytes === null) return [];
      return file.parse(JSON.parse(new TextDecoder().decode(bytes))).collapsed;
    })
    .catch(() => [])
    .then((ids) => {
      const next = new Set<string>(ids);
      for (const [id, collapsed] of early) {
        if (collapsed) next.add(id);
        else next.delete(id);
      }
      loaded = true;
      publish(new Set([...next].slice(-kept)));
      if (early.size) save();
      early.clear();
    });
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    toggle(id: string) {
      const next = new Set(snapshot);
      if (!next.delete(id)) next.add(id);
      publish(next.size > kept ? new Set([...next].slice(-kept)) : next);
      if (loaded) save();
      else early.set(id, next.has(id));
    },
  };
}
