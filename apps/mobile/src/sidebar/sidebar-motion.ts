import { Extrapolation, interpolate } from "react-native-reanimated";

/**
 * The drawer's one motion, read by everything that moves with it: the screen sinking back, the
 * glass frosting over it and the list arriving on that glass. All of it follows the drawer's
 * progress, 0 closed to 1 open, which is linear in the finger's travel, so the parts never drift
 * apart and a drag shows exactly as much as the finger has pulled.
 *
 * Each part takes its own stretch of that way and eases out across it (`stretch`): most of a
 * part's change comes at the start of its stretch, so the first points of a swipe already frost
 * the screen and bring the list in, and the last points only settle what is there. Closing runs
 * the same way back.
 */

/** Where a part is along its stretch of the drawer's way, `from` to `to`, eased out. */
export function stretch(progress: number, from: number, to: number): number {
  "worklet";
  const t = interpolate(progress, [from, to], [0, 1], Extrapolation.CLAMP);
  const rest = 1 - t;
  return 1 - rest * rest * rest;
}

/** How far the finger travels to open the drawer fully: a thumb's reach, whatever the width. */
export function drawerTravel(width: number): number {
  return Math.min(travel.most, Math.max(travel.least, width * travel.share));
}
const travel = { least: 180, most: 240, share: 0.5 } as const;

/**
 * How far a slow release must have carried the drawer from where it rested for it to go on to
 * the other side: a third of the way. The parts are front-loaded, so a third of the way in
 * already looks open, and letting go there must not take it away again; closing asks the same
 * third back.
 */
export const commit = 0.35;

/**
 * Opening at a press of Menu, with no finger to follow: an ease in and out over a little under
 * half a second. The parts are front-loaded already, so the drawer's own way starts gently and
 * they unfold one after another — the glass, then the list rippling down over about a quarter
 * second — rather than all at once in the first frames, and the screen settles under them last.
 */
export const reveal = { duration: 480, easing: [0.5, 0, 0.2, 1] } as const;

/** The glass over the screen: frosted by the time the drawer is under half way. */
export const frost = { end: 0.42 } as const;

/**
 * The screen as the drawer comes: it sinks back a little and drifts away from the list, its
 * corners rounding as it leaves the window's, so it reads as something set down under the glass
 * rather than covered over.
 */
export const sink = { corner: 38, cornerEnd: 0.14, scale: 0.06, shift: 0.05 } as const;

/**
 * The list arriving on the glass: each part fades in and settles the last points from the
 * leading side, a beat after the part before it, so the list ripples in from the top. The ripple
 * stops deepening after `deepest` parts, so a long list is all there by the time it is open.
 */
export const arrival = { deepest: 8, shift: 28, span: 0.36, step: 0.035 } as const;

/** The floating controls: they come up into place a moment after the list starts. */
export const lift = { delay: 0.1, rise: 10, scale: 0.9, span: 0.34 } as const;
