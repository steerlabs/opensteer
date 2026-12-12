// Compress travel past either end like a scroll view at its limit. The
// spring retains its momentum, and the projected phone stays inside the shot.
export function resist(position: number): number {
  const end = Math.max(0, Math.min(position, 1));
  const travel = 0.045;
  return end + travel * Math.tanh((position - end) / travel);
}

// Pull the bodies apart before they cross in depth. The glass banks into
// the turn, then eases flat so the controls on the front screen stay legible.
export function pose(side: -1 | 1, depth: number, roll: number) {
  const arc = Math.sin(Math.PI * depth);
  const x = side * (144 + 108 * depth + 78 * arc);
  const y = 47 + 76 * depth + 8 * arc;
  const z = 35 - 331 * depth;
  const yaw = -side * (6 + 9 * depth + 18 * arc);
  const tilt = side * (5 + 6 * roll - 7 * arc);
  const pitch = 1 + 4 * roll - 6 * arc;
  // Project the center explicitly. Some WebKit compositors flatten translateZ
  // on a scaled ancestor, making the far handset appear as large as the near one.
  const distance = 1850 - z;
  const scale = 1850 / distance;
  return `translate3d(${x * scale}px, ${y * scale}px, 0) scale(${scale}) perspective(${distance}px) rotateZ(${tilt}deg) rotateY(${yaw}deg) rotateX(${pitch}deg)`;
}
