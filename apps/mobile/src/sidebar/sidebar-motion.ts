import { Extrapolation, interpolate } from "react-native-reanimated";

/**
 * The drawer's one motion, read by everything that moves with it: the list sliding in, the
 * screen sinking back under it, and the glass frosting over that screen. All of it follows the
 * drawer's progress, 0 closed to 1 open, which is the finger's travel over `drawerTravel`.
 *
 * The list is what the finger holds: it slides in from the leading edge exactly as far as the
 * finger has come (`slide`), so whatever is under the finger stays under it, and the drawer is
 * only as open as it has been pulled. Everything else keeps pace with it rather than running
 * ahead: the screen sinks back in step, the glass and dim deepen across most of the way, and the
 * list's parts fade in a beat after one another as they come. Nothing finishes in the first
 * points of a swipe, so a slow pull reads as a pull, and closing runs the same way back.
 */

/** Where a part is along its stretch of the drawer's way, `from` to `to`, eased out. */
export function stretch(progress: number, from: number, to: number): number {
  "worklet";
  const t = interpolate(progress, [from, to], [0, 1], Extrapolation.CLAMP);
  const rest = 1 - t;
  return 1 - rest * rest;
}

/** Where a part is along its stretch of the drawer's way, `from` to `to`, eased in and out. */
export function blend(progress: number, from: number, to: number): number {
  "worklet";
  const t = interpolate(progress, [from, to], [0, 1], Extrapolation.CLAMP);
  return t * t * (3 - 2 * t);
}

/**
 * How far the finger travels to open the drawer fully, which is also how far the list slides:
 * most of the window, as a sidebar of that width is pulled across it, within a thumb's reach.
 */
export function drawerTravel(width: number): number {
  return Math.min(travel.most, Math.max(travel.least, width * travel.share));
}
const travel = { least: 240, most: 340, share: 0.72 } as const;

/**
 * How far past open the finger may pull the list, as the system's scroll views give: it moves
 * less the further it goes, and never more than `overpullReach`.
 */
export function overpull(distance: number): number {
  "worklet";
  if (distance <= 0) return 0;
  return (1 - 1 / ((distance * 0.55) / overpullReach + 1)) * overpullReach;
}
const overpullReach = 48;

/**
 * The pull past open that `overpull` gives as `shown`: where a finger catching a drawer still
 * springing back from past open takes hold, so the list stays exactly where it was caught.
 */
export function overpullFrom(shown: number): number {
  "worklet";
  if (shown <= 0) return 0;
  const held = Math.min(shown, overpullReach - 0.5);
  return ((overpullReach / 0.55) * held) / (overpullReach - held);
}

/**
 * Where a release sends the drawer. The release's speed carries it on for `projection` seconds,
 * as a thrown thing slows, and where that lands past half way opens it; a throw faster than
 * `flick` goes the way it was thrown from wherever it is. A slow pull let go short of half way
 * goes back, so the drawer does only what the finger asked of it.
 */
export const release = { flick: 1000, line: 0.5, projection: 0.2 } as const;

/**
 * Opening at a press of Menu, with no finger to follow: the list glides in and slows into place,
 * as it would after a throw, over a little under half a second.
 */
export const reveal = { duration: 440, easing: [0.32, 0.72, 0, 1] } as const;

/** The glass over the screen: frosting across most of the way, fully by `end`. */
export const frost = { end: 0.7 } as const;

/**
 * The screen as the drawer comes: it sinks back a little and drifts away from the list in step
 * with it, its corners rounding as it leaves the window's, so it reads as something set down
 * under the glass rather than covered over.
 */
export const sink = { corner: 38, cornerEnd: 0.18, scale: 0.06, shift: 0.06 } as const;

/**
 * The list's parts as it slides in: each fades in over `span` of the way, a beat after the part
 * above it, so the list ripples in from the top as it comes. The ripple stops deepening after
 * `deepest` parts, so a long list is all there before the drawer is open.
 */
export const arrival = { deepest: 8, span: 0.45, step: 0.03 } as const;

/** The floating controls: they come up into place a moment after the list starts. */
export const lift = { delay: 0.15, rise: 10, scale: 0.92, span: 0.45 } as const;
