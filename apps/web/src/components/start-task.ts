import { useShell } from "./app-shell.js";
import { useStartTaskFor } from "./start-task-draft.js";

/** Opens Home with these words in its draft, for the person to finish and send. */
export function useStartTask(): (text: string) => void {
  const { hostClient } = useShell();
  return useStartTaskFor(hostClient);
}
