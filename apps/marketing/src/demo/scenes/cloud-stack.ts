// Orthographic product shot. Dimensions are in the original 1536 × 1024 artwork's units.
export const HALF = 438;
export const RADIUS = 102;
export const HOME = 0.56;
const QUARTER = Math.PI / 2;

export interface StackPose {
  angle: number;
  tilt: number;
  lower: number;
  upper: number;
  light: number;
  power: number;
}

export function stackLayout(pose: StackPose) {
  const cos = Math.cos(pose.angle);
  const sin = Math.sin(pose.angle);
  const vertical = Math.sqrt(1 - pose.tilt ** 2);
  const width = (HALF - RADIUS) * (Math.abs(cos) + Math.abs(sin)) + RADIUS;
  const baseHeight = 96 * vertical;
  const bodyHeight = 76 * vertical;
  const lidHeight = 54 * vertical;
  // The two springs control gaps, never absolute heights. Even a rapid reversal
  // cannot drive a plate through the one below it.
  const lower = (5 + Math.max(0, pose.lower) * 123) * vertical;
  const upper = (5 + Math.max(0, pose.upper) * 145) * vertical;
  const base = (lower + upper + lidHeight + bodyHeight - baseHeight) / 2;
  const middle = base - lower - bodyHeight;
  const lid = middle - upper - lidHeight;
  return { cos, sin, width, baseHeight, bodyHeight, lidHeight, base, middle, lid };
}

export type Layout = ReturnType<typeof stackLayout>;

// Walk the visible half of the rounded square, right to left. The four circular
// corners project to elliptical arcs. The gaps between them are the flat faces.
export function corners(angle: number, tilt: number) {
  const arcs = [];
  const start = Math.floor(angle / QUARTER);
  for (let i = start; i < start + 3; i++) {
    const from = i * QUARTER - angle;
    if (from >= Math.PI) break;
    const distance = Math.SQRT2 * (HALF - RADIUS);
    arcs.push({
      x: distance * Math.cos(from + QUARTER / 2),
      y: distance * Math.sin(from + QUARTER / 2) * tilt,
      start: Math.max(0, from),
      end: Math.min(Math.PI, from + QUARTER),
    });
  }
  return arcs;
}
