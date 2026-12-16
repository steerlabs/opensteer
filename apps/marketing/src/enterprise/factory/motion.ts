// Distances in metres. The two arms hand the same carton to successive belts.
// A cycle starts at pickup. The suction cups release half a cycle later.
export const beltY = 1.1,
  beltZ = -1.65,
  robotZ = -4.35,
  hubY = 1.74;
export const upper = 2.85,
  forearm = 2.52,
  cartonHeight = 0.94,
  toolLength = 0.63;
export const cycle = 4.2,
  station = 5.5,
  reach = 2.2,
  stagger = 2.45;

const ease = (t: number) => {
  const u = Math.max(0, Math.min(1, t));
  return u * u * (3 - 2 * u);
};
function carry(u: number) {
  const across = ease((u - 0.2) / 0.6);
  const lift = ease(u / 0.31) * ease((1 - u) / 0.31);
  return { x: reach * (2 * across - 1), y: 1.53 * lift, z: beltZ + 0.28 * lift };
}
export function grip(phase: number) {
  if (phase <= 0.5) return carry(phase * 2);
  const back = carry((1 - phase) * 2);
  return { ...back, y: back.y + 0.37 * ease((phase - 0.5) * 9) * ease((1 - phase) * 9) };
}
export function joints(phase: number) {
  const p = grip(phase);
  const height = beltY + cartonHeight + toolLength + p.y - hubY;
  const horizontal = Math.hypot(p.x, p.z - robotZ);
  const diagonal = Math.hypot(height, horizontal);
  const shoulder =
    Math.atan2(horizontal, height) -
    Math.acos((upper ** 2 + diagonal ** 2 - forearm ** 2) / (2 * upper * diagonal));
  const elbow = Math.acos((diagonal ** 2 - upper ** 2 - forearm ** 2) / (2 * upper * forearm));
  return { base: Math.atan2(p.x, p.z - robotZ), shoulder, elbow };
}
export function packageAt(age: number) {
  const entry = -station - reach,
    exit = station + reach;
  const speed = (2 * (station - reach)) / (stagger - 0.5);
  if (age < 0) return { x: entry + age * speed, y: 0, z: beltZ };
  if (age > 0.5 && age < stagger)
    return { x: -station + reach + (age - 0.5) * speed, y: 0, z: beltZ };
  if (age > stagger + 0.5) return { x: exit + (age - stagger - 0.5) * speed, y: 0, z: beltZ };
  const second = age >= stagger;
  const p = carry(2 * (second ? age - stagger : age));
  return { ...p, x: p.x + (second ? station : -station) };
}
