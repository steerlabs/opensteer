import { space, touchTarget } from "../theme.js";

/*
 * A toolbar's arithmetic, apart from what draws it, so a test that stands in for the bar's
 * views measures with the same numbers the bar does.
 */

/** Gaps around a top browser toolbar when standing outside iPhone Duo's top band. */
export const headBarGap = { above: space[4], below: space[8] } as const;

/**
 * The narrowest a toolbar's capsule is drawn: room for a glyph, the place's own
 * name ("stripe.com"), and its inline Ask or Agent pill beside it.
 */
const capsuleLeast = 4 * touchTarget;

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
  return { drawn: count > 999 ? "999+" : String(count), said: String(count) };
}
