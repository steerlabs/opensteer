import { useShell } from "./app-shell.js";
import { useStartTaskFor } from "./start-task-draft.js";
import { useOptionalWorkspace } from "./workspace/workspace-context.js";

/** Opens Home with these words in its draft, for the person to finish and send. */
export function useStartTask(): (text: string) => void {
  const { hostClient } = useShell();
  return useStartTaskFor(hostClient);
}

/** Where a task opens, from pages that may stand outside a workspace. */
export function useThreadPath(): (threadId: string) => string {
  const nav = useOptionalWorkspace()?.nav;
  return nav?.threadPath ?? ((threadId) => `/tasks/${encodeURIComponent(threadId)}`);
}
