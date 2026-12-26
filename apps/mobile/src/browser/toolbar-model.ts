import { space, touchTarget } from "../theme.js";

/*
 * A toolbar's arithmetic, apart from what draws it, so a test that stands in for the bar's
 * views measures with the same numbers the bar does.
 */

/** Gaps around a top browser toolbar when standing outside iPhone Duo's top band. */
export const headBarGap = { above: space[4], below: space[8] } as const;

/** The room a page's address keeps: a domain such as "wikipedia.org", read whole. */
const addressLeast = 94;
/** And a Mac app's icon and name: "Calendar". */
const appLeast = space[14] + 20 + space[8] + 72;
/** The gaps and padding between a page's history, its capsule and its dock. */
const pageGaps = 2 * space[12] + 2 * space[8];

/**
 * What a page's bar `width` wide (null before it is measured) has room for. Back, chat, Tabs and
 * the profile always stand. Make room for More, then Reload, then Forward. On the narrowest
 * screen a single menu holds profile and page actions.
 */
export function pageBarRoom(width: number | null): {
  readonly more: boolean;
  readonly forward: boolean;
  readonly reload: boolean;
} {
  const fits = (controls: number) =>
    width === null || width - pageGaps - controls * touchTarget >= addressLeast;
  return { more: fits(5), forward: fits(7), reload: fits(6) };
}

/**
 * Whether a Mac app's Keyboard stands in its bar `width` wide, beside Back, chat, Tabs and More, or
 * beside More alone where iPhone Duo's column holds the others (`rail`): narrower, it waits in
 * More, so the app's name keeps room to be read.
 */
export function keyboardFits(width: number | null, rail: boolean): boolean {
  const [controls, gaps] = rail ? [2, 2] : [5, 4];
  return (
    width === null || width - 2 * space[12] - gaps * space[8] - controls * touchTarget >= appLeast
  );
}
