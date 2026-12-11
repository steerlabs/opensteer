import type { Point } from "./engine.js";

/**
 * How a person's hand moves a mouse, so the film's pointer reads as someone at the desk and not a
 * tween. A reach is two strokes: a quick ballistic sweep that lands a little long or short of the
 * target, then a short slow correction onto it. The sweep curves the way a wrist pivots, its speed
 * peaks early and tails off, and its time grows with the log of the distance (Fitts), so a long
 * reach is only a little slower than a short one.
 */

/** A small seeded random source, so every loop of the film moves the same way. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Minimum-jerk position along a stroke: the smooth start and stop of a practised movement. */
const minJerk = (t: number): number => t * t * t * (10 + t * (-15 + 6 * t));

/** How long a reach of `dist` canvas pixels takes, in ms. */
function reachTime(dist: number): number {
  return Math.round(110 + 105 * Math.log2(1 + dist / 26));
}

interface Reach {
  duration: number;
  /** Keyframes, evenly spaced in time, ready for a linear Web Animation. */
  frames: Point[];
}

/**
 * The path a hand takes from one point to another. `rand` decides the small things a person never
 * does the same way twice: how far the sweep curves, whether it lands long or short, and by how much.
 */
export function reach(from: Point, to: Point, rand: () => number, ms?: number): Reach {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  const duration = Math.max(90, Math.round(ms ?? reachTime(dist)));
  const ux = dist > 0 ? dx / dist : 0;
  const uy = dist > 0 ? dy / dist : 0;
  // The perpendicular a wrist curves toward: mostly the same side, now and then the other.
  const side = rand() < 0.78 ? 1 : -1;
  const px = -uy * side;
  const py = ux * side;

  // Short hops are one stroke. Longer reaches land off the mark and correct.
  const corrects = dist > 70;
  const overshoot = corrects
    ? Math.min(16, dist * (0.025 + rand() * 0.035)) * (rand() < 0.7 ? 1 : -0.6)
    : 0;
  const drift = corrects ? (rand() - 0.5) * Math.min(10, dist * 0.02) : 0;
  const land = {
    x: to.x + ux * overshoot + px * drift,
    y: to.y + uy * overshoot + py * drift,
  };
  const bow = dist * (0.05 + rand() * 0.08);
  const c1 = {
    x: from.x + dx * 0.3 + px * bow,
    y: from.y + dy * 0.3 + py * bow,
  };
  const c2 = {
    x: from.x + dx * 0.72 + px * bow * 0.55,
    y: from.y + dy * 0.72 + py * bow * 0.55,
  };
  const bezier = (s: number): Point => {
    const k = 1 - s;
    return {
      x: k * k * k * from.x + 3 * k * k * s * c1.x + 3 * k * s * s * c2.x + s * s * s * land.x,
      y: k * k * k * from.y + 3 * k * k * s * c1.y + 3 * k * s * s * c2.y + s * s * s * land.y,
    };
  };

  // The sweep takes most of the time; the correction is short, slow and straight.
  const split = corrects ? 0.74 + rand() * 0.08 : 1;
  const steps = Math.max(8, Math.min(72, Math.round(duration / 14)));
  const frames: Point[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    if (t <= split) {
      // A small skew moves the peak speed earlier than halfway, as a real reach does.
      const u = t / split;
      frames.push(bezier(minJerk(Math.pow(u, 0.88))));
    } else {
      const u = minJerk((t - split) / (1 - split));
      frames.push({ x: land.x + (to.x - land.x) * u, y: land.y + (to.y - land.y) * u });
    }
  }
  frames[frames.length - 1] = { x: to.x, y: to.y };
  return { duration, frames };
}

/** How long a person lingers on a target before pressing, in ms. */
export const settle = (rand: () => number): number => Math.round(70 + rand() * 90);

/**
 * The gap after typing one character, in ms: bursts within a word, a beat at the space, longer at
 * punctuation, and now and then a pause to think.
 */
export function keyGap(ch: string | undefined, cps: number, rand: () => number): number {
  const base = 1000 / cps;
  if (ch === "." || ch === "," || ch === "?" || ch === "!") return base * (1.5 + rand() * 0.9);
  if (ch === " ") return base * (rand() < 0.06 ? 2 + rand() * 1.2 : 0.85 + rand() * 0.4);
  return base * (0.5 + rand() * 0.6);
}
