import { Aborted, type Ctx } from "./engine.js";
import { settle } from "./hand.js";

/**
 * The film's vocabulary of moves: the person's mouse and finger, an agent's click, and the small
 * state changes (a task row, a tab, the dock) every scene of the product makes the same way.
 */

/** The person's macOS pointer, and a fingertip for the phone. */
export const YOU_CURSOR = `<span class="fc fc--you"><svg viewBox="0 0 20 24" aria-hidden="true"><path d="M2.5 1.8v17.6l4.6-4.4 3.1 6.9 3.2-1.4-3.1-6.8h6.4z"/></svg></span>`;
export const TOUCH_CURSOR = `<span class="fc fc--touch"></span>`;
export const YOU = ".fc--you";
export const TOUCH = ".fc--touch";

/** Adds words to an element's data-at list, the film's way of moving a surface forward. */
export function step(ctx: Ctx, sel: string, ...words: string[]): void {
  for (const el of ctx.all(sel)) {
    const have = new Set((el.dataset["at"] ?? "").split(" ").filter(Boolean));
    for (const w of words) have.add(w);
    el.dataset["at"] = [...have].join(" ");
  }
}

/** Runs a background thread of the story beside the main one; it stops when the film moves on. */
export function bg(fn: () => Promise<void>): void {
  void fn().catch((error: unknown) => {
    if (!(error instanceof Aborted)) throw error;
  });
}

export async function press(ctx: Ctx, sel: string, ms = 160): Promise<void> {
  ctx.cls(sel, "is-press");
  await ctx.wait(ms);
  ctx.cls(sel, "is-press", false);
}

/**
 * The person moves the mouse to something and clicks it. A hand never lands dead centre, and it
 * rests on the target for a beat before pressing.
 */
export async function clickOn(ctx: Ctx, sel: string, fx = 0.5, fy = 0.5): Promise<void> {
  const jx = (ctx.rand() - 0.5) * 0.16;
  const jy = (ctx.rand() - 0.5) * 0.2;
  await ctx.fly(YOU, ctx.at(sel, fx + jx, fy + jy));
  await ctx.wait(settle(ctx.rand));
  ctx.cls(sel, "is-press");
  await ctx.click(YOU);
  ctx.cls(sel, "is-press", false);
}

/** The person points at something without clicking it, and lingers. */
export async function hover(ctx: Ctx, sel: string, fx = 0.5, fy = 0.5): Promise<void> {
  await ctx.fly(YOU, ctx.at(sel, fx + (ctx.rand() - 0.5) * 0.12, fy + (ctx.rand() - 0.5) * 0.16));
}

/**
 * A finger taps the phone: it appears where it touches the glass, presses, and lifts. Between
 * taps there is nothing to see, as with a real hand over a phone.
 */
export async function tap(ctx: Ctx, sel: string, fx = 0.5, fy = 0.5): Promise<void> {
  const at = ctx.at(sel, fx + (ctx.rand() - 0.5) * 0.08, fy + (ctx.rand() - 0.5) * 0.12);
  await ctx.fly(TOUCH, at, { ms: 0 });
  // The reach to the glass, unseen; then the touch.
  await ctx.wait(240 + ctx.rand() * 160);
  ctx.cls(TOUCH, "is-down");
  ctx.cls(sel, "is-press");
  await ctx.wait(110);
  ctx.cls(TOUCH, "is-down", false);
  ctx.cls(sel, "is-press", false);
  await ctx.wait(120);
}

/**
 * An agent's click where its pointer now is (after `await aim(...)`): a ring marks it, and the
 * page answers a beat later, as a real page does.
 */
export async function agentClick(ctx: Ctx, sites: HTMLElement[]): Promise<void> {
  if (ctx.instant) return ctx.wait(160);
  const pointers: HTMLElement[] = [];
  for (const s of sites) {
    const pointer = s.querySelector<HTMLElement>(":scope > .acur");
    if (pointer) pointers.push(pointer);
  }
  // Restart click rings on the Mac and its live mirror with one layout read.
  for (const pointer of pointers) pointer.classList.remove("is-click");
  if (pointers.length) void pointers[0]!.offsetWidth;
  for (const pointer of pointers) pointer.classList.add("is-click");
  await ctx.wait(160);
}

/** Marks a turn of a conversation as said, so it rises into view. */
export function say(ctx: Ctx, sel: string, on = true): void {
  ctx.cls(sel, "is-said", on);
}

export function setRow(ctx: Ctx, task: string, state: string): void {
  ctx.set(`.st[data-task="${task}"]`, "state", state);
  ctx.set(`.ip__row[data-task="${task}"]`, "state", state);
}

/**
 * A task finishes as it does in the app: its row turns done, its work log folds to "Worked for …",
 * and the composer's Stop goes back to Send.
 */
export function finish(ctx: Ctx, task: string): void {
  setRow(ctx, task, "done");
  ctx.cls(`[data-work="${task}"]:not(.work--ext)`, "is-done");
  ctx.set(`[data-dk="${task}"] .cmp`, "send", "send");
}

export function selectRow(ctx: Ctx, task: string | null): void {
  for (const el of ctx.all(".st")) el.classList.toggle("is-on", el.dataset["task"] === task);
}

/** Shows a tab's page in the middle of the window, and marks the tab as the one open. */
export function selectTab(ctx: Ctx, tab: string, place = tab): void {
  for (const el of ctx.all(".tb[data-tab]"))
    el.classList.toggle("is-on", el.dataset["tab"] === tab);
  for (const el of ctx.all(".ow .pl")) el.classList.toggle("is-shown", el.dataset["pl"] === place);
  for (const el of ctx.all(".ow")) el.dataset["pl"] = place;
}

/** Opens a page of the dock: New task, or a task's conversation; "" closes it. */
export function dock(ctx: Ctx, page: string): void {
  for (const el of ctx.all(".ow")) el.dataset["dock"] = page;
  for (const el of ctx.all(".ow__dock .dk"))
    el.classList.toggle("is-shown", el.dataset["dk"] === page);
}

/**
 * Puts a task's mark on a tab it is working in, as the product does; null clears it. An asking
 * task adds the amber badge.
 */
export function occupy(ctx: Ctx, tab: string, markHtml: string | null, asking = false): void {
  for (const el of ctx.all(`.tb[data-tab="${tab}"]`)) {
    const occ = el.querySelector<HTMLElement>(".tb__occ");
    if (!occ) continue;
    occ.querySelector(".tm")?.remove();
    if (markHtml) occ.insertAdjacentHTML("afterbegin", markHtml);
    el.classList.toggle("has-occ", markHtml !== null);
    el.classList.toggle("is-asking", markHtml !== null && asking);
  }
}

/** Shows one of the iPhone app's screens. */
export function screen(ctx: Ctx, name: string, sel = ".ip"): void {
  for (const ip of ctx.all(sel)) {
    ip.dataset["scr"] = name;
    for (const el of ip.querySelectorAll<HTMLElement>(":scope .ip__scr"))
      el.classList.toggle("is-shown", el.dataset["scr"] === name);
  }
}

export async function compose(ctx: Ctx, text: string, cps = 48): Promise<void> {
  ctx.cls('[data-dk="new"] .cmp', "is-focus");
  await ctx.wait(260);
  await ctx.type('[data-dk="new"] .cmp__text', text, { cps });
  ctx.cls('[data-dk="new"] .cmp', "is-ready");
  await ctx.wait(200);
}

export function clearCompose(ctx: Ctx): void {
  ctx.one('[data-dk="new"] .cmp__text').textContent = "";
  ctx.cls('[data-dk="new"] .cmp', "is-ready", false);
  ctx.cls('[data-dk="new"] .cmp', "is-focus", false);
}
