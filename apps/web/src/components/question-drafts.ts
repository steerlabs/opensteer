import type { QuestionSession } from "./question-session.js";

/** What is begun of answers, apart from the questions, so that signing out clears it without them. */
export const sessions = new Map<string, QuestionSession>();
export const listeners = new Set<() => void>();
export const questionDraftPrefix = "opensteer:question:";

export function subscribeQuestionDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hasQuestionDrafts(): boolean {
  for (const session of sessions.values())
    if (
      Object.values(session.drafts).some(
        (draft) => draft.typed || draft.selected.length || draft.files?.length,
      )
    )
      return true;
  try {
    return Object.keys(sessionStorage).some((key) => key.startsWith(questionDraftPrefix));
  } catch {
    // A restricted tab can't rule out an answer saved earlier.
    return true;
  }
}

/** Explicit sign-out clears even the questions that are no longer on screen. */
export function clearQuestionDrafts(): void {
  sessions.clear();
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(questionDraftPrefix)) sessionStorage.removeItem(key);
  } catch {
    // Memory still has to be cleared when the browser denies access to tab storage.
  }
  for (const listener of listeners) listener();
}
