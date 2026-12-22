import { headerFontScaleLimit, space, touchTarget } from "../theme.js";

/*
 * A toolbar's arithmetic, apart from what draws it, so a test that stands in for the bar's
 * views measures with the same numbers the bar does.
 */

/** Gaps around a top browser toolbar when standing outside iPhone Duo's top band. */
export const headBarGap = { above: space[4], below: space[8] } as const;

/**
 * The narrowest a Mac app's or phone's capsule is drawn: room for a glyph, the place's own
 * name, and its inline Ask or Agent pill beside it.
 */
const capsuleLeast = 4 * touchTarget;

/**
 * How wide a toolbar must be for its capsule to keep `capsuleLeast` beside this many round
 * controls, with the gaps and padding between them. Narrower, a bar moves a control into its
 * More, as Safari does.
 */
export function toolbarRoom(controls: number): number {
  return 2 * space[12] + controls * (touchTarget + space[8]) + capsuleLeast;
}

/** The room a page's address keeps: a domain such as "wikipedia.org", read whole. */
const addressLeast = 94;
/** The pill inside the address capsule: Ask, an agent's words, or its dot alone. */
const pillRoom = { ask: 48, mark: touchTarget, words: 86 } as const;

/**
 * What a page's bar `width` wide (null before it is measured) shows, as Safari's gives its room to
 * the address: Back, the way out, Tabs and the page's menu always stand, a full touch target each.
 * Forward joins Back while there is somewhere to go forward to. Where the address would be too
 * short to read, the pill keeps only its dot, then waits in the page's menu, and on the narrowest
 * screens Forward waits there too.
 */
export function pageBarRoom(input: {
  /** Agents are in the tab, so the pill says so rather than Ask. */
  readonly agents: boolean;
  readonly fontScale: number;
  readonly forward: boolean;
  readonly width: number | null;
}): { readonly forward: boolean; readonly pill: "mark" | "none" | "words" } {
  const { agents, width } = input;
  const room = (forward: boolean) => {
    if (width === null) return Infinity;
    const controls = (forward ? 5 : 4) * touchTarget;
    return width - 2 * space[12] - 2 * space[8] - controls - space[14] - addressLeast;
  };
  const forward = input.forward && room(true) >= 0;
  const left = room(forward);
  const words = Math.min(headerFontScaleLimit, input.fontScale);
  if (left >= (agents ? pillRoom.words : pillRoom.ask) * words) return { forward, pill: "words" };
  return { forward, pill: agents && left >= pillRoom.mark ? "mark" : "none" };
}

/** A control's count as it is drawn and as it is said, from the one number. */
export function countFace(count: number): { readonly drawn: string; readonly said: string } {
  return { drawn: count > 999 ? "999+" : String(count), said: String(count) };
}
