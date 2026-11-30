import { space, touchTarget } from "../theme.js";

/*
 * A toolbar's arithmetic, apart from what draws it, so a test that stands in for the bar's
 * views measures with the same numbers the bar does.
 */

/**
 * The narrowest a toolbar's capsule is drawn: room for a glyph and a site's own name
 * ("stripe.com"), or a task's first few words under it.
 */
const capsuleLeast = 3 * touchTarget;

/**
 * How wide a toolbar must be for its capsule to keep `capsuleLeast` beside this many round
 * controls, with the gaps and padding between them. The way out is one control (Back, or the
 * Menu where there is nothing to go back to). Narrower, a bar moves a control into its More, as
 * Safari does.
 */
export function toolbarRoom(controls: number): number {
  return 2 * space[12] + controls * (touchTarget + space[8]) + capsuleLeast;
}

/** A control's count as it is drawn and as it is said, from the one number. */
export function countFace(count: number): { readonly drawn: string; readonly said: string } {
  return count > 99
    ? { drawn: "∞", said: "more than 99" }
    : { drawn: String(count), said: String(count) };
}
