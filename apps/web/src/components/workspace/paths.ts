/**
 * Addresses of what the workspace opens, with no imports, so a module bundled on its own (an app's
 * frame) can name them without bringing the workspace along.
 */

/** A task's address. */
export function taskPath(threadId: string): string {
  return `/tasks/${encodeURIComponent(threadId)}`;
}

/** A connected agent's one view: everything it did here. */
export function agentViewPath(connectionId: string): string {
  return `/agents/${encodeURIComponent(connectionId)}`;
}

/** Asks the shell to open the first task asking something, at its question, as the Mac menu bar does. */
export const needsYouSearchParam = "needs-you";
