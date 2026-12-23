import { requestTitleText, type AuthenticatedUser } from "@opensteer/core";
import type { RequestView } from "./client.js";
import { isQuestionRequest } from "./question-answers.js";

/**
 * What the one input surface at the bottom of a Thread is for, right now.
 *
 * Idle, it is the message composer. When the agent asks for something, the
 * focused pending Request docks into the same surface above it. A question
 * turns the text field into its answer: options dock above,
 * and what is typed is the person's own answer to that question, never a
 * message. Every other Request is answered only with its own controls: the
 * field stays an ordinary message beside it, and is hidden only while a form
 * collects its own answers. Both applications dock the same Request the same
 * way, so this decision is made once here rather than in each of their composers.
 */

export type SurfaceTextRole = "answer" | "hidden" | "message";

export interface SurfaceModel {
  request: RequestView;
  denied: "administrator" | "requester" | null;
  /** Pending Requests waiting behind the focused one. */
  queued: number;
  /** Title of the oldest waiting Request, so a preempted card is still named. */
  queuedTitle: string | null;
  textRole: SurfaceTextRole;
}

export function deriveSurface(
  requests: readonly RequestView[],
  user: Pick<AuthenticatedUser, "id"> | null,
  /** The Request a person asked to see, when it is still waiting. */
  focusRequestId: string | null = null,
): SurfaceModel | null {
  const pending = requests
    .filter((request) => request.status === "pending")
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
  const request =
    pending.find(({ id }) => id === focusRequestId) ??
    pending.find((candidate) => candidate.mode === "live") ??
    pending[0];
  if (!request) return null;

  const denied =
    request.requiredActor === "requester" && request.requestedBy !== user?.id
      ? ("requester" as const)
      : null;

  // A command an agent proposed is answered only by its card's buttons: whatever is typed below it
  // is a message, never an answer (an answer to it would decline it).
  const textRole: SurfaceTextRole =
    denied || request.command
      ? "message"
      : isQuestionRequest(request)
        ? "answer"
        : request.mode === "live" && request.presentation.kind === "form"
          ? "hidden"
          : "message";

  const waiting = pending.filter((candidate) => candidate.id !== request.id);
  return {
    denied,
    queued: waiting.length,
    queuedTitle: waiting[0] ? requestTitleText(waiting[0].presentation) : null,
    request,
    textRole,
  };
}

/** Connection and execution state belong outside the editable message field. */
export function threadComposerPlaceholder(empty: boolean, approvalOpen = false): string {
  // Writing past an open approval answers it: the Home declines it and gives the agent the words.
  if (approvalOpen) return "Decline, and say what to do instead…";
  return empty ? "Message…" : "Reply…";
}
