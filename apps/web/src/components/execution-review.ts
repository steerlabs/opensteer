import { Refusal } from "./use-action.js";
import type { ThreadAccessMode } from "@opensteer/core";
import {
  type ExecutionSwitchReview,
  type ExecutionSelection,
  type HostClient,
} from "@opensteer/client/host";

/** What the reader agreed to when a session-ending choice was applied. */
export interface ReviewedContinuation {
  readonly expectedProviderSessionId: string | null;
}

/** Everything a review settled before its choice is applied. */
export interface ReviewedChoice {
  /** Present when the choice ends the session the reader was looking at. */
  readonly continuation?: ReviewedContinuation;
  /**
   * Present when the engine cannot keep the conversation's access mode: the
   * mode the reader chose for it, applied before the engine changes.
   */
  readonly accessMode?: ThreadAccessMode;
}

export {
  reviewExecutionSwitch,
  reviewFreshStart,
  type AccessChange,
  type ExecutionSwitchReview,
} from "@opensteer/client/host";

/** What is kept and what starts fresh, and when. */
export function switchConsequence(
  review: Extract<ExecutionSwitchReview, { kind: "fresh" | "incompatible" }>,
): string {
  const consequence = `Your messages stay here. ${review.engineName} starts fresh, with recent messages, your shared notes, and access to earlier conversation.`;
  return review.replying ? `${consequence} The reply in progress finishes first.` : consequence;
}

/**
 * The one way a Thread's execution changes: a plain pick, a reviewed fresh
 * start, or a reviewed move that needs another access mode. The Host keeps a
 * Thread's mode across a change of engine and refuses an engine that cannot
 * enforce it, so a mode chosen in the review lands first — but only after the
 * review is asked again of the live Thread, so one that went stale while the
 * reader read it changes nothing. If the engine change is then refused, the
 * error says the mode did change.
 */
export async function applyThreadExecution(input: {
  readonly hostClient: Pick<HostClient, "updateThreadAccess" | "updateThreadExecution">;
  /** The review of this selection against the Thread as it is now. */
  readonly recheck: () => ExecutionSwitchReview;
  readonly reviewed?: ReviewedChoice | undefined;
  readonly selection: ExecutionSelection;
  readonly threadId: string;
}): Promise<void> {
  const { hostClient, recheck, reviewed, selection, threadId } = input;
  const change = {
    harnessInstanceId: selection.harnessInstanceId,
    modelSelection: selection.modelSelection,
  };
  const continuation = reviewed?.continuation;
  const accessMode = reviewed?.accessMode;
  if (accessMode) {
    const live = recheck();
    if (live.kind === "unavailable") throw new Refusal(live.detail);
    const stillAsReviewed =
      live.kind !== "compatible" &&
      live.access?.offered.includes(accessMode) === true &&
      (live.kind === "access"
        ? continuation === undefined
        : continuation?.expectedProviderSessionId === live.expectedProviderSessionId);
    if (!stillAsReviewed) {
      throw new Refusal("This conversation changed while you were choosing. Choose again.");
    }
    await hostClient.updateThreadAccess(threadId, accessMode);
  }
  await (continuation
    ? hostClient.updateThreadExecution(threadId, change, {
        expectedProviderSessionId: continuation.expectedProviderSessionId,
      })
    : hostClient.updateThreadExecution(threadId, change));
}
