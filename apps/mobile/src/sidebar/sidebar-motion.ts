/**
 * The drawer has one position in finger points. The panel alone stretches past open.
 * Everything behind it and every row uses progress clamped to the journey from 0 to 1.
 * Keep these calculations usable on the UI thread without React or native dependencies.
 */

export function drawerTravel(width: number): number {
  return Math.min(340, Math.max(240, width * 0.72));
}

/**
 * Rubber-band the visible excess only. The slope starts at one so the panel crosses
 * the edge at the finger's speed, then approaches a 48-point limit. Keep the limit
 * local because a worklet captures module constants at definition time.
 */
export function overpull(distance: number): number {
  "worklet";
  const limit = 48;
  return distance > 0 ? distance / (1 + distance / limit) : 0;
}

/** Project a release 200 ms ahead. A deliberate flick wins from either edge. */
export function opensOnRelease(pull: number, travel: number, velocity: number): boolean {
  "worklet";
  if (Math.abs(velocity) > 1000) return velocity > 0;
  return Math.min(pull, travel) + velocity * 0.2 > travel / 2;
}

/**
 * Finish a tap, a throw or a partial drag on one bounded curve. Match the incoming
 * velocity toward the destination and come to rest with zero velocity and acceleration.
 * Shorter distances take less time. A fast throw can shorten it further.
 */
export function settleTiming(remaining: number, travel: number, velocity: number) {
  "worklet";
  const distance = Math.abs(remaining);
  const speed = Math.max(0, Math.sign(remaining) * velocity);
  // A dismissal or a return from overpull lands a little sooner than a reveal.
  const durationAtRest =
    100 + (remaining < 0 ? 160 : 200) * Math.sqrt(Math.min(1, distance / travel));
  // The curve is monotone for an initial slope of 0…4. Limit the duration first
  // to preserve the finger's speed, then cap the slope for very short flicks.
  const duration =
    speed > 0 ? Math.max(96, Math.min(durationAtRest, (4000 * distance) / speed)) : durationAtRest;
  const slope = distance > 0 ? Math.min(4, (speed * duration) / (1000 * distance)) : 0;
  return {
    duration,
    easing: (t: number) => {
      const rest = 1 - t;
      return 1 - rest * rest * rest * rest * (1 + (4 - slope) * t);
    },
  };
}

/** A row fades in quickly, then eases into place. */
export function stretch(progress: number, from: number, to: number): number {
  "worklet";
  const t = Math.min(1, Math.max(0, (progress - from) / (to - from)));
  return t * (2 - t);
}

/** Ease both ends so the last few points of a close leave no visible tint. */
export function blend(progress: number, from: number, to: number): number {
  "worklet";
  const t = Math.min(1, Math.max(0, (progress - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

/** Fade the edge of the list over the last few points. At zero opacity it releases touches. */
export const panelFade = { start: 0.02, end: 0.1 } as const;

/** The controls and the glass leave together. The list still follows the last few points. */
export const lift = { delay: 0.06, rise: 10, scale: 0.92, span: 0.54 } as const;
export const frost = { start: lift.delay, end: 0.7 } as const;
export const sink = { corner: 38, cornerEnd: 0.3, scale: 0.06, shift: 0.06 } as const;

/** Stagger the first few rows and bring the rest in together. */
export const arrival = { deepest: 8, span: 0.45, step: 0.03 } as const;
