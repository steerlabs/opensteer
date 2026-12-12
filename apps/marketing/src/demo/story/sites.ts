import type { Ctx, Point } from "./engine.js";
import { ic, type TaskTone } from "./kit.js";

/**
 * Shared pieces for the pages inside the film's tabs and app windows. A page can be drawn more than
 * once, e.g. again inside the phone; an agent's pointer inside it is placed relative to the page, so
 * every copy moves with it.
 */

/**
 * The product's own pointer arrow (apps/web cursor-motion): 16x18, its tip at (2, 2), filled with
 * the task's colour and outlined in white so it reads on any page.
 */
const ARROW = `<svg class="acur__ptr" viewBox="0 0 16 18" aria-hidden="true"><path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z"/></svg>`;

/** The product's working pointer: its arrow, with the task's glyph and title on its colour. */
export const agentPointer = (tone: TaskTone, glyph: string, title: string): string =>
  `<span class="acur acur--${tone}">${ARROW}<span class="acur__name">${ic(glyph)}${title}</span></span>`;

/** As the product does, a pointer that has rested this long (ms) folds its label away. */
const LABEL_QUIET_MS = 2600;
/** Where the label sits from the arrow's tip, in the product. */
const LABEL_X = 11;
const LABEL_Y = 15;
/** A pointer that has only just appeared lets its arrival read before it acts. */
const ARRIVE_MS = 220;

const moves = new WeakMap<HTMLElement, number>();

/**
 * Where a point of `el` sits in `root`'s own pixels (`root` being the box its pointer is placed in), from the settled layout: a slide-in or a
 * scroll still under way does not throw the aim. Null when the element is not laid out (hidden),
 * because a pointer sent there would land somewhere else.
 */
export function pointIn(root: HTMLElement, el: HTMLElement, fx: number, fy: number): Point | null {
  if (!el.getClientRects().length) return null;
  let x = el.offsetWidth * fx;
  let y = el.offsetHeight * fy;
  let node: HTMLElement | null = el;
  while (node && node !== root) {
    x += node.offsetLeft;
    y += node.offsetTop;
    const parent = node.offsetParent as HTMLElement | null;
    if (parent && parent !== root) {
      x += parent.clientLeft;
      y += parent.clientTop;
    }
    node = parent;
  }
  if (node !== root) return null;
  // Less any scrolled boxes between the two.
  for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
    x -= p.scrollLeft;
    y -= p.scrollTop;
  }
  return { x, y };
}

/**
 * Moves an agent's pointer onto an element in every copy of a page, and resolves once it is there,
 * so whatever the agent does next happens under the pointer. Positions are measured in each copy's
 * own layout, so a scaled mirror on the phone lands on the same row as the Mac. A pointer not yet
 * shown appears at its first point rather than gliding in from nowhere, as the product's does.
 */
export async function aim(
  ctx: Ctx,
  copies: HTMLElement[],
  target: string,
  fx = 0.5,
  fy = 0.5,
): Promise<void> {
  // Finish measuring all live views before changing classes on any one of them.
  const targets: {
    root: HTMLElement;
    pointer: HTMLElement;
    to: Point;
    flipX: boolean;
    flipY: boolean;
  }[] = [];
  let arrived = false;
  for (const root of copies) {
    const pointer = root.querySelector<HTMLElement>(":scope > .acur");
    if (!pointer) continue;
    // A copy that is not on screen (a mirror not shown yet) is measured when it next is; its
    // pointer appears there then, rather than gliding from wherever it was left.
    if (!root.getClientRects().length) {
      root.classList.remove("is-aimed");
      continue;
    }
    const el = root.querySelector<HTMLElement>(target);
    const to = el ? pointIn(root, el, fx, fy) : null;
    if (!to) {
      if (import.meta.env.DEV) console.warn(`aim: ${target} is not on screen to point at`);
      continue;
    }
    // The product's rule: the label hangs to the other side when it would cross the picture's edge.
    const label = pointer.querySelector<HTMLElement>(".acur__name");
    // The four-up overview enlarges the cursor independently of the page.
    const scale = Number.parseFloat(getComputedStyle(pointer).scale) || 1;
    const w = (label?.offsetWidth ?? 0) * scale;
    const h = (label?.offsetHeight ?? 0) * scale;
    targets.push({
      root,
      pointer,
      to,
      flipX: to.x + LABEL_X * scale + w > root.clientWidth,
      flipY: to.y + LABEL_Y * scale + h > root.clientHeight,
    });
  }
  const glides: Promise<void>[] = [];
  for (const { root, pointer, to, flipX, flipY } of targets) {
    root.classList.toggle("is-flip", flipX);
    root.classList.toggle("is-flip-y", flipY);
    root.classList.remove("is-quiet");
    const fresh = !root.classList.contains("is-aimed") || root.classList.contains("is-idle");
    if (fresh) arrived = true;
    root.classList.remove("is-idle");
    root.classList.add("is-aimed");
    moves.set(root, (moves.get(root) ?? 0) + 1);
    glides.push(ctx.glide(pointer, to, { snap: fresh }));
  }
  await Promise.all(glides);
  if (ctx.instant) return;
  if (arrived) await ctx.wait(ARRIVE_MS);
  // Resting, the label folds away; the next move brings it back.
  for (const root of copies) {
    const stamp = moves.get(root);
    void ctx.wait(LABEL_QUIET_MS).then(
      () => {
        if (moves.get(root) === stamp) root.classList.add("is-quiet");
      },
      () => {},
    );
  }
}
