import type { BrowserEditingTarget } from "@opensteer/client/host";
import type { PersonFillStatus } from "@opensteer/protocol";

/** What a fill that did not happen means to the person, and what they can do. */
const unfilled: Record<Exclude<PersonFillStatus, "filled" | "cancelled">, string> = {
  changed: "This login changed on your Mac. Tap the field to see it again.",
  denied: "Filling saved logins is turned off in Passwords on your Mac.",
  stale: "The page changed. Tap the field and try again.",
  expired: "Tap the field and try again.",
  unavailable: "Passwords on your Mac isn’t available right now. Try again in a moment.",
};

/** The Mac fills the selected login and reports the result for that offer. */
export function createPageAutofill(input: {
  readonly editing: Pick<BrowserEditingTarget, "get" | "subscribe" | "fillAutofill">;
  readonly onChosen: () => void;
  readonly onFilled: () => void;
  readonly onUnfilled: (detail: string) => void;
}) {
  const { editing } = input;
  /** The offer this phone asked to fill, until its answer or its withdrawal. */
  let awaiting: string | null = null;
  const stop = editing.subscribe(() => {
    if (awaiting === null) return;
    const autofill = editing.get().autofill;
    if (autofill?.offer.offerId !== awaiting) awaiting = null;
    else if (autofill.result !== null) {
      awaiting = null;
      if (autofill.result === "filled") input.onFilled();
      else if (autofill.result !== "cancelled") input.onUnfilled(unfilled[autofill.result]);
    }
  });
  return {
    choose(loginId: string): void {
      const autofill = editing.get().autofill;
      if (
        !autofill ||
        autofill.pending !== null ||
        !autofill.offer.accounts.some(({ id }) => id === loginId)
      )
        return;
      input.onChosen();
      awaiting = autofill.offer.offerId;
      editing.fillAutofill(loginId);
    },
    stop,
  };
}
