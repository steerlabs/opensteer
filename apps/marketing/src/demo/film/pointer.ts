/**
 * How a pointer moves in the film. A hand does not slide a mouse at one speed along a ruler: it
 * leaves quickly, swings through a shallow arc, and spends the last third of the trip homing in
 * on what it wants. Then it rests a moment, and only then clicks. This turns a list of stops into
 * keyframes that move that way, so every pointer in the film (the person's and an agent's) is
 * paced by the same hand.
 */

/** Leaves where it is at `from` and comes to rest on (x, y) at `to`: both shares of the work. */
export type Trip = readonly [from: number, to: number, x: number, y: number, bow?: number];

type Point = readonly [number, number];

/** Least-jerk travel, leaned forward: the peak of speed comes early and the landing is long. */
const travel = (t: number): number => {
  const u = t ** 0.82;
  return u * u * u * (10 - 15 * u + 6 * u * u);
};

const pct = (share: number): string => `${Number((share * 100).toFixed(3))}%`;
const em = (value: number): string => `${Number(value.toFixed(3))}em`;

/**
 * The pointer's path as `@keyframes`, sampled finely enough to play straight (`linear`).
 * `place` writes one position: pages move their cursors with `transform`, the window with `translate`.
 */
export function pointerPath(
  name: string,
  start: Point,
  trips: readonly Trip[],
  place: (x: string, y: string) => string = (x, y) => `translate: ${x} ${y}`,
): string {
  const frames: string[] = [];
  const put = (share: number, [x, y]: Point): void => {
    frames.push(`${pct(Math.min(1, Math.max(0, share)))} { ${place(em(x), em(y))}; }`);
  };
  let here = start;
  put(0, here);
  trips.forEach(([from, to, x, y, bow], index) => {
    const there: Point = [x, y];
    const [dx, dy] = [there[0] - here[0], there[1] - here[1]];
    const far = Math.hypot(dx, dy);
    // A wrist swings: the path bows a little to one side, more on a long trip, never the same twice.
    const lean = (bow ?? (index % 2 === 0 ? 0.11 : -0.08)) * far;
    const mid: Point = [
      (here[0] + there[0]) / 2 - (dy / (far || 1)) * lean,
      (here[1] + there[1]) / 2 + (dx / (far || 1)) * lean,
    ];
    put(from, here);
    const steps = Math.max(8, Math.min(26, Math.round(far * 1.6) + 8));
    for (let i = 1; i <= steps; i++) {
      const s = travel(i / steps);
      const r = 1 - s;
      put(from + ((to - from) * i) / steps, [
        r * r * here[0] + 2 * r * s * mid[0] + s * s * there[0],
        r * r * here[1] + 2 * r * s * mid[1] + s * s * there[1],
      ]);
    }
    here = there;
  });
  put(1, here);
  return `@keyframes ${name} {\n${frames.join("\n")}\n}`;
}

/**
 * A click, seen: the ring that spreads from the tip (`ring`) and the arrow dipping as the button
 * goes down (`press`). `width` is how long one click takes, as a share of the work.
 */
export function pointerClicks(
  ring: string,
  press: string,
  clicks: readonly number[],
  width = 0.02,
): string {
  const rings: string[] = [`0% { opacity: 0; scale: 0.4; }`];
  const presses: string[] = [`0% { scale: 1; }`];
  for (const at of clicks) {
    rings.push(
      `${pct(at - 0.001)} { opacity: 0; scale: 0.4; }`,
      `${pct(at)} { opacity: 0.9; scale: 0.45; }`,
      `${pct(at + width)} { opacity: 0; scale: 1.3; }`,
    );
    presses.push(
      `${pct(at - width * 0.4)} { scale: 1; }`,
      `${pct(at)} { scale: 0.84; }`,
      `${pct(at + width * 0.7)} { scale: 1; }`,
    );
  }
  rings.push(`100% { opacity: 0; scale: 1.3; }`);
  presses.push(`100% { scale: 1; }`);
  return `@keyframes ${ring} {\n${rings.join("\n")}\n}\n@keyframes ${press} {\n${presses.join("\n")}\n}`;
}

/** Puts generated keyframes in the page, once for each name they are filed under. */
export function fileKeyframes(id: string, css: string): void {
  if (typeof document === "undefined") return;
  const tag =
    document.querySelector<HTMLStyleElement>(`style[data-film="${id}"]`) ??
    document.head.appendChild(Object.assign(document.createElement("style"), { textContent: "" }));
  tag.dataset["film"] = id;
  tag.textContent = css;
}
