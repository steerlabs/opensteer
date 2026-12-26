import { useState } from "react";
import type { useBrowserSignInCopy } from "./use-browser-sign-in-copy.js";

/** An update can close open pages. Confirm only the browser named in this receipt. */
export function useBrowserUpdateConfirmation(
  result: NonNullable<ReturnType<typeof useBrowserSignInCopy>["result"]>,
) {
  const [review, setReview] = useState<{ to: string; name: string } | null>(null);
  const { update, to } = result;
  if (!update) return null;
  const { name, pending } = update;
  const confirming = !pending && review?.to === to && review.name === name;
  return {
    pending,
    message: confirming
      ? `Reopening ${name} may discard unsaved form entries.`
      : pending
        ? `Reopening ${name}…`
        : `To copy sign-ins, update ${name}.`,
    label: pending ? "Updating…" : confirming ? "Update and reopen" : "Update…",
    cancel: confirming ? () => setReview(null) : null,
    press: () => {
      if (pending) return;
      if (!confirming) return setReview({ to, name });
      setReview(null);
      update.reopen();
    },
  };
}
